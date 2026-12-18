import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import WebSocket from 'ws';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
// @ts-expect-error plain JavaScript, no types
import { startRelay } from '../relay/relay.mjs';
import { Gateway, hostInfo } from '../src/remote/serve.js';
import { folderIndex } from '../src/remote/folders.js';
import { remoteCommand } from '../src/remote/config.js';
import { Handshake, Opener, generateKeyPair, seal, type KeyPair } from '../src/remote/noise.js';
import { applyPatch, type WireState } from '../src/remote/wire.js';
import { lockPath, socketPath } from '../src/remote/sockets.js';
import { FAKE_BIN, FIXTURES } from './helpers.js';

// The whole path: a phone-like client does Noise over the relay, the gateway
// checks it and starts a real `binder host` process (built from dist/), which
// runs the fake claude.

const ROOT = join(import.meta.dirname, '..');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean, ms = 15000) {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error('timed out');
    await sleep(25);
  }
}

let cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const f of cleanup.reverse()) await f();
  cleanup = [];
});

beforeAll(() => {
  execFileSync('npm', ['run', 'build'], { cwd: ROOT, stdio: 'ignore' });
}, 120000);

async function setup(opts: { paused?: boolean; root?: string } = {}) {
  const dir = mkdtempSync('/tmp/bs-');
  process.env.BINDER_STATE_DIR = join(dir, 's');
  process.env.BINDER_CLAUDE_BIN = FAKE_BIN;
  process.env.BINDER_FAKE_FIXTURE = join(FIXTURES, 'two-turns-stdin.jsonl');
  process.env.CLAUDE_CONFIG_DIR = join(dir, 'claude');
  delete process.env.BINDER_FAKE_DELAY_MS;
  // No shared secret here: the relay tests cover it, and the gateway gets it from the proxy in production.
  const relay = await startRelay({ port: 0, host: '127.0.0.1', log: () => {} });
  cleanup.push(() => relay.close());
  const config = join(dir, 'remote.json');
  const out = process.stdout.write;
  process.stdout.write = (() => true) as typeof process.stdout.write;
  try {
    remoteCommand(['init', '--relay', `ws://127.0.0.1:${relay.port}/relay/mac`, '--root', opts.root ?? ROOT], config);
  } finally {
    process.stdout.write = out;
  }
  const raw = JSON.parse(readFileSync(config, 'utf8'));
  raw.notify = false;
  if (opts.paused) raw.paused = true;
  const phone = generateKeyPair();
  raw.devices = [{ name: 'test-phone', publicKey: phone.publicKey.toString('base64'), added: 'now' }];
  writeFileSync(config, JSON.stringify(raw));
  const macPublic = (await import('../src/remote/noise.js')).publicKeyOf(Buffer.from(raw.privateKey, 'base64'));
  return { dir, relay, config, phone, macPublic };
}

function gateway(config: string) {
  const gw = new Gateway(config);
  cleanup.push(() => gw.stop());
  return gw;
}

// The gateway is on the relay once it logs so; a client before that gets "computer offline".
async function connected(config: string) {
  const log = join(config, '..', 'remote.log');
  await until(() => existsSync(log) && readFileSync(log, 'utf8').includes('relay connected'));
}

type Phone = {
  ws: WebSocket;
  state: WireState | null;
  msgs: Record<string, unknown>[];
  closed: () => boolean;
  request: (t: string, f?: Record<string, unknown>) => Promise<{ ok: boolean; result?: Record<string, unknown>; error?: string }>;
  raw: (text: string) => void;
};

async function phone(port: number, me: KeyPair, macPublic: Buffer): Promise<Phone> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/relay/phone`);
  cleanup.push(() => ws.terminate());
  const hs = new Handshake({ initiator: true, s: me, rs: macPublic });
  let opener: Opener | null = null;
  let closed = false;
  const replies = new Map<number, (r: never) => void>();
  const p: Phone = {
    ws,
    state: null,
    msgs: [],
    closed: () => closed,
    request: (t, f = {}) => {
      const id = nextId++;
      for (const c of seal(hs.send!, JSON.stringify({ t, id, ...f }))) ws.send(c);
      return new Promise((r) => replies.set(id, r));
    },
    raw: (text: string) => {
      for (const c of seal(hs.send!, text)) ws.send(c);
    },
  };
  let nextId = 1;
  ws.on('close', () => (closed = true));
  ws.on('error', () => {});
  let ready: () => void = () => {};
  const handshaken = new Promise<void>((resolve) => (ready = resolve));
  ws.on('close', () => ready());
  ws.on('message', (d) => {
    const b = Buffer.from(d as Buffer);
    if (!opener) {
      hs.readMessage(b);
      opener = new Opener(hs.receive!);
      ready();
      return;
    }
    const text = opener.open(b);
    if (text === null) return;
    const m = JSON.parse(text);
    p.msgs.push(m);
    if (m.t === 'snapshot') p.state = m.state;
    else if (m.t === 'patch' && p.state) p.state = applyPatch(p.state, m);
    else if (m.t === 'reply') replies.get(m.id)?.(m as never);
  });
  await new Promise<void>((resolve) => ws.on('open', () => resolve()));
  ws.send(hs.writeMessage(Buffer.from('{"v":1}')));
  await handshaken;
  return p;
}

describe('gateway end to end', () => {
  it('starts a session for an enrolled phone and streams it back', async () => {
    const { relay, config, phone: me, macPublic } = await setup();
    gateway(config).connect();
    await connected(config);
    const p = await phone(relay.port, me, macPublic);
    const list = await p.request('list');
    expect(list.ok).toBe(true);
    expect(list.result!.roots).toEqual([ROOT]);

    const sessionId = '00000000-0000-4000-8000-0000000000e1';
    cleanup.push(() => {
      // The host the gateway started would otherwise idle on for minutes.
      if (existsSync(lockPath(sessionId))) process.kill(Number(readFileSync(lockPath(sessionId), 'utf8')), 'SIGTERM');
    });
    const opened = await p.request('open', { cwd: ROOT, sessionId });
    expect(opened).toMatchObject({ ok: true, result: { sessionId } });
    expect(existsSync(socketPath(sessionId))).toBe(true);
    await until(() => p.state !== null);

    await p.request('send', { text: 'first prompt' });
    await until(() => p.state!.tabs[0]?.status === 'done');
    expect(JSON.stringify(p.state!.tabs[0].blocks)).toContain('A');

    const again = await p.request('list');
    const row = (again.result!.sessions as { id: string; live: boolean }[]).find((s) => s.id === sessionId);
    expect(row?.live).toBe(true);

    // The registry's views: the open set, the folders, one folder.
    const openIds = async () => ((await p.request('list', { view: 'open' })).result!.sessions as { id: string }[]).map((r) => r.id);
    expect(await openIds()).toContain(sessionId);
    const folders = (await p.request('list', { view: 'folders' })).result!.folders as { folder: string; open: number }[];
    expect(folders.find((f) => f.folder === ROOT)?.open).toBeGreaterThanOrEqual(1);
    const inRoot = (await p.request('list', { view: 'folder', folder: ROOT })).result!.sessions as { id: string; open: boolean }[];
    expect(inRoot[0]).toMatchObject({ open: true });
    expect(inRoot.map((r) => r.id)).toContain(sessionId);

    // The session's binder quits: the phone hears it ended, and its connection stays up.
    process.kill(Number(readFileSync(lockPath(sessionId), 'utf8')), 'SIGTERM');
    await until(() => p.msgs.some((m) => m.t === 'detached'));
    expect(p.closed()).toBe(false);
    expect((await p.request('list')).ok).toBe(true);

    // A host that ends leaves its session open; only close takes it out of the open set.
    expect(await openIds()).toContain(sessionId);
    expect(await p.request('close', { sessionId: 'nope' })).toMatchObject({ ok: false, error: 'Bad session id' });
    expect(await p.request('close', { sessionId: '00000000-0000-4000-8000-0000000000ef' })).toMatchObject({ ok: false, error: 'No such session' });
    expect((await p.request('close', { sessionId })).ok).toBe(true);
    expect(await openIds()).not.toContain(sessionId);

    // Outside the roots: refused.
    expect((await p.request('open', { cwd: '/tmp' })).ok).toBe(false);
    expect(readFileSync(join(config, '..', 'remote.log'), 'utf8')).toContain('test-phone send "first prompt"');
  }, 60000);

  it('creates a missing folder inside the roots, only when asked', async () => {
    const root = mkdtempSync('/tmp/bs-root-');
    const { relay, config, phone: me, macPublic } = await setup({ root });
    gateway(config).connect();
    await connected(config);
    const p = await phone(relay.port, me, macPublic);
    const sessionId = '00000000-0000-4000-8000-0000000000e4';
    cleanup.push(() => {
      if (existsSync(lockPath(sessionId))) process.kill(Number(readFileSync(lockPath(sessionId), 'utf8')), 'SIGTERM');
    });
    const fresh = join(root, 'new', 'project');
    expect((await p.request('open', { cwd: fresh, sessionId })).error).toMatch(/Not a directory/);
    expect(existsSync(fresh)).toBe(false);

    // A symlinked parent that leads outside the roots: refused, nothing made.
    const outside = mkdtempSync('/tmp/bs-out-');
    symlinkSync(outside, join(root, 'out'));
    expect((await p.request('open', { cwd: join(root, 'out', 'x'), create: true })).error).toMatch(/outside the allowed folders/);
    expect(existsSync(join(outside, 'x'))).toBe(false);

    expect(await p.request('open', { cwd: fresh, sessionId, create: true })).toMatchObject({ ok: true, result: { sessionId } });
    expect(statSync(fresh).isDirectory()).toBe(true);
    expect(readFileSync(join(config, '..', 'remote.log'), 'utf8')).toContain(`created ${fresh}`);
  }, 60000);

  it('lists the folders inside the roots, shallowest first, without attaching', async () => {
    const root = realpathSync(mkdtempSync('/tmp/bs-root-'));
    for (const d of ['app/src/deep', 'app/node_modules/x', 'app/.git', 'app/App.xcodeproj', 'web']) mkdirSync(join(root, d), { recursive: true });
    writeFileSync(join(root, 'notes.md'), '');
    symlinkSync(mkdtempSync('/tmp/bs-out-'), join(root, 'out-link'));
    const { relay, config, phone: me, macPublic } = await setup({ root });
    gateway(config).connect();
    await connected(config);
    const p = await phone(relay.port, me, macPublic);
    const folders = ['', 'app', 'web', 'app/src', 'app/src/deep'].map((d) => join(root, d));
    expect(await p.request('folder_index')).toMatchObject({ ok: true, result: { folders, cut: false } });
    expect(await folderIndex([root], 2)).toEqual({ folders: folders.slice(0, 2), cut: true });
  }, 60000);

  it("starts a new session in the named worktree of the folder's repo", async () => {
    const root = realpathSync(mkdtempSync('/tmp/bs-wt-'));
    const repo = join(root, 'app');
    mkdirSync(repo);
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-C', repo, ...args], { encoding: 'utf8' });
    git('init', '-q', '-b', 'main');
    writeFileSync(join(repo, 'a.txt'), 'a\n');
    git('add', '.');
    git('commit', '-qm', 'init');
    const { relay, config, phone: me, macPublic } = await setup({ root });
    gateway(config).connect();
    await connected(config);
    const p = await phone(relay.port, me, macPublic);
    const sessionId = '00000000-0000-4000-8000-0000000000e7';
    cleanup.push(() => {
      if (existsSync(lockPath(sessionId))) process.kill(Number(readFileSync(lockPath(sessionId), 'utf8')), 'SIGTERM');
    });
    expect(await p.request('open', { cwd: repo, sessionId, worktree: 'todo-7-fix' })).toMatchObject({ ok: true, result: { sessionId } });
    const tree = join(root, 'app-worktrees', 'todo-7-fix');
    expect(existsSync(join(tree, 'a.txt'))).toBe(true);
    expect((await hostInfo(sessionId))?.cwd).toBe(tree);
    expect(readFileSync(join(config, '..', 'remote.log'), 'utf8')).toContain(`made the worktree ${tree}`);
  }, 60000);

  it('will not start a session another program already runs', async () => {
    const { relay, config, phone: me, macPublic } = await setup();
    gateway(config).connect();
    await connected(config);
    const sessionId = '00000000-0000-4000-8000-0000000000e2';
    // Stands in for an older binder or `claude --resume` holding the session.
    const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)', sessionId]);
    cleanup.push(() => holder.kill());
    await sleep(200);
    const p = await phone(relay.port, me, macPublic);
    const r = await p.request('open', { cwd: ROOT, sessionId, resume: true });
    expect(r.ok).toBe(false);
    expect(r.error).toContain(`pid ${holder.pid}`);
    expect(existsSync(socketPath(sessionId))).toBe(false);
  });

  it('falls back to a host with no UI when iTerm cannot be driven', async () => {
    const { dir, relay, config, phone: me, macPublic } = await setup();
    const raw = JSON.parse(readFileSync(config, 'utf8'));
    raw.launcher = 'iterm';
    writeFileSync(config, JSON.stringify(raw));
    // An osascript that fails like a refused Automation permission.
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'osascript'), '#!/bin/sh\necho "Not authorized to send Apple events to iTerm2. (-1743)" >&2\nexit 1\n', { mode: 0o755 });
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    cleanup.push(() => void (process.env.PATH = path));
    gateway(config).connect();
    await connected(config);
    const p = await phone(relay.port, me, macPublic);
    const sessionId = '00000000-0000-4000-8000-0000000000e3';
    cleanup.push(() => {
      if (existsSync(lockPath(sessionId))) process.kill(Number(readFileSync(lockPath(sessionId), 'utf8')), 'SIGTERM');
    });
    expect(await p.request('open', { cwd: ROOT, sessionId })).toMatchObject({ ok: true });
    expect(readFileSync(join(config, '..', 'remote.log'), 'utf8')).toContain('-1743');
  }, 60000);

  it('refuses a phone that is not enrolled', async () => {
    const { relay, config, macPublic } = await setup();
    gateway(config).connect();
    await connected(config);
    const p = await phone(relay.port, generateKeyPair(), macPublic);
    await until(() => p.closed());
    expect(p.msgs).toEqual([]);
    expect(readFileSync(join(config, '..', 'remote.log'), 'utf8')).toContain('not enrolled');
  });

  it('tells a phone that remote control is paused', async () => {
    const { relay, config, phone: me, macPublic } = await setup({ paused: true });
    gateway(config).connect();
    await connected(config);
    const p = await phone(relay.port, me, macPublic);
    await until(() => p.closed());
    expect(p.msgs[0]).toMatchObject({ t: 'closed' });
  });

  it('drops a connected phone when it is revoked, without waiting for its next request', async () => {
    const { relay, config, phone: me, macPublic } = await setup();
    gateway(config).connect();
    await connected(config);
    const p = await phone(relay.port, me, macPublic);
    expect((await p.request('list')).ok).toBe(true);
    // Revoke: rewrite the config with no enrolled devices. The phone sends nothing more.
    const raw = JSON.parse(readFileSync(config, 'utf8'));
    raw.devices = [];
    writeFileSync(config, JSON.stringify(raw));
    await until(() => p.closed(), 6000);
    expect(p.msgs.at(-1)).toMatchObject({ t: 'closed', reason: expect.stringContaining('no longer enrolled') });
  }, 15000);

  it('survives a client sending a non-object JSON message', async () => {
    const { relay, config, phone: me, macPublic } = await setup();
    gateway(config).connect();
    await connected(config);
    const p = await phone(relay.port, me, macPublic);
    expect((await p.request('list')).ok).toBe(true);
    p.raw('null'); // valid JSON, not a request: must not crash the gateway
    await until(() => p.closed(), 6000);
    // The gateway is still alive: a fresh phone can connect and list.
    const p2 = await phone(relay.port, me, macPublic);
    expect((await p2.request('list')).ok).toBe(true);
  }, 15000);

  it('confines path completion to the allowed roots', async () => {
    const { relay, config, phone: me, macPublic } = await setup();
    gateway(config).connect();
    await connected(config);
    const p = await phone(relay.port, me, macPublic);
    const sessionId = '00000000-0000-4000-8000-0000000000e5';
    cleanup.push(() => {
      if (existsSync(lockPath(sessionId))) process.kill(Number(readFileSync(lockPath(sessionId), 'utf8')), 'SIGTERM');
    });
    await p.request('open', { cwd: ROOT, sessionId });
    await until(() => p.state !== null);
    const inside = await p.request('complete', { partial: 'src/' });
    expect(inside.ok).toBe(true);
    expect((inside.result!.items as string[]).length).toBeGreaterThan(0);
    for (const partial of ['/etc/pa', '~/', '../../']) {
      expect((await p.request('complete', { partial })).result!.items).toEqual([]);
    }
  }, 60000);

  it('drops a connected phone when remote control is paused mid-session', async () => {
    const { relay, config, phone: me, macPublic } = await setup();
    gateway(config).connect();
    await connected(config);
    const p = await phone(relay.port, me, macPublic);
    expect((await p.request('list')).ok).toBe(true);
    const raw = JSON.parse(readFileSync(config, 'utf8'));
    raw.paused = true;
    writeFileSync(config, JSON.stringify(raw));
    await until(() => p.closed(), 6000);
    expect(p.msgs.at(-1)).toMatchObject({ t: 'closed', reason: expect.stringContaining('paused') });
  }, 15000);
});

describe('binder sessions', () => {
  // A transcript as Claude Code writes it: enough of its first line to summarize.
  function transcript(configDir: string, id: string, prompt: string, entrypoint: string) {
    const dir = join(configDir, 'projects', '-private-tmp');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${id}.jsonl`), JSON.stringify({ type: 'user', cwd: '/private/tmp', gitBranch: 'main', entrypoint, message: { content: prompt } }) + '\n');
  }

  it('lists the sessions /resume offers from every config dir, as JSON', () => {
    const dir = mkdtempSync('/tmp/bs-');
    const main = join(dir, 'claude');
    const work = join(dir, 'claude-work');
    transcript(main, '00000000-0000-4000-8000-0000000000b1', 'fix the parser', 'cli');
    transcript(main, '00000000-0000-4000-8000-0000000000b2', 'a hook run', 'sdk-cli');
    transcript(work, '00000000-0000-4000-8000-0000000000b3', 'review the PR', 'cli');
    // Renamed in Claude Code: the list shows the name, not the first prompt.
    transcript(main, '00000000-0000-4000-8000-0000000000b4', 'look into the flaky test', 'cli');
    appendFileSync(join(main, 'projects', '-private-tmp', '00000000-0000-4000-8000-0000000000b4.jsonl'), JSON.stringify({ type: 'custom-title', customTitle: 'Flaky test hunt' }) + '\n');
    const config = join(dir, 'config.json');
    writeFileSync(config, JSON.stringify({ configDirs: { [join(dir, 'w')]: work } }));
    const out = execFileSync(process.execPath, [join(ROOT, 'bin/binder.mjs'), 'sessions'], {
      encoding: 'utf8',
      env: { ...process.env, BINDER_STATE_DIR: join(dir, 's'), CLAUDE_CONFIG_DIR: main, BINDER_CONFIG: config },
    });
    const rows = JSON.parse(out) as { id: string; title: string; cwd: string; branch?: string; live: boolean }[];
    expect(rows.map((r) => r.title).sort()).toEqual(['Flaky test hunt', 'fix the parser', 'review the PR']);
    expect(rows[0]).toMatchObject({ cwd: '/private/tmp', branch: 'main', live: false });

    // Archived: still listed for the Mac app, marked; searched by what was said.
    const env = { ...process.env, BINDER_STATE_DIR: join(dir, 's'), CLAUDE_CONFIG_DIR: main, BINDER_CONFIG: config };
    const binder = (...args: string[]) => execFileSync(process.execPath, [join(ROOT, 'bin/binder.mjs'), 'sessions', ...args], { encoding: 'utf8', env });
    binder('--archive', '00000000-0000-4000-8000-0000000000b1');
    const after = JSON.parse(binder()) as { id: string; archived?: boolean }[];
    expect(after.find((r) => r.id === '00000000-0000-4000-8000-0000000000b1')?.archived).toBe(true);
    expect(after.filter((r) => r.archived)).toHaveLength(1);
    expect(JSON.parse(binder('--search', 'flaky'))).toEqual([{ id: '00000000-0000-4000-8000-0000000000b4', snippet: 'look into the flaky test' }]);
    binder('--unarchive', '00000000-0000-4000-8000-0000000000b1');
    expect((JSON.parse(binder()) as { archived?: boolean }[]).some((r) => r.archived)).toBe(false);
  });

  it("still lists the default account's sessions when started with the work account's CLAUDE_CONFIG_DIR", () => {
    // The Mac app launched from a shell in the work folder passes its hook's CLAUDE_CONFIG_DIR on.
    const dir = mkdtempSync('/tmp/bs-');
    const work = join(dir, 'claude-work');
    transcript(join(dir, '.claude'), '00000000-0000-4000-8000-0000000000c1', 'personal project', 'cli');
    transcript(work, '00000000-0000-4000-8000-0000000000c2', 'work project', 'cli');
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ configDirs: { [join(dir, 'w')]: work } }));
    const out = execFileSync(process.execPath, [join(ROOT, 'bin/binder.mjs'), 'sessions'], {
      encoding: 'utf8',
      env: { ...process.env, HOME: dir, BINDER_STATE_DIR: join(dir, 's'), CLAUDE_CONFIG_DIR: work, BINDER_CONFIG: join(dir, 'config.json') },
    });
    expect((JSON.parse(out) as { title: string }[]).map((r) => r.title).sort()).toEqual(['personal project', 'work project']);
  });

  it('refuses an unknown or missing session id and an unknown flag, changing nothing', () => {
    const dir = mkdtempSync('/tmp/bs-');
    const env = { ...process.env, BINDER_STATE_DIR: join(dir, 's'), CLAUDE_CONFIG_DIR: join(dir, 'claude'), BINDER_CONFIG: join(dir, 'config.json') };
    const cases: [string[], string][] = [
      [['--archive', 'not-a-session'], 'No session not-a-session'],
      [['--unarchive', 'not-a-session'], 'No session not-a-session'],
      [['--archive'], 'binder sessions --archive needs a session id'],
      [['--nope'], 'Unknown: binder sessions --nope (--search TEXT, --archive ID, --unarchive ID, --open, --folders, --folder PATH, --close ID [--force], --resolve ID, --watch)'],
    ];
    for (const [args, error] of cases) {
      const r = spawnSync(process.execPath, [join(ROOT, 'bin/binder.mjs'), 'sessions', ...args], { encoding: 'utf8', env });
      expect([r.status, JSON.parse(r.stdout), r.stderr.trim()]).toEqual([1, { error }, error]);
    }
    expect(existsSync(join(dir, 's', 'archived.json'))).toBe(false);
  });
});

describe('binder schedule add', () => {
  it('keeps --cwd as an absolute path', () => {
    const dir = realpathSync(mkdtempSync('/tmp/bs-'));
    mkdirSync(join(dir, 'app'));
    const env = { ...process.env, BINDER_STATE_DIR: join(dir, 's'), CLAUDE_CONFIG_DIR: join(dir, 'claude'), BINDER_CONFIG: join(dir, 'config.json') };
    const add = (cwd: string) => JSON.parse(execFileSync(process.execPath, [join(ROOT, 'bin/binder.mjs'), 'schedule', 'add', '--when', 'hourly', '--cwd', cwd, '--', 'x'], { encoding: 'utf8', env, cwd: dir })).cwd;
    expect(add('.')).toBe(dir);
    expect(add('app')).toBe(join(dir, 'app'));
  });
});
