import { describe, it, expect, afterEach } from 'vitest';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, utimesSync, writeFileSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { connect } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { closeSession, readSessions, resolveSession, upsertSession } from '../src/sessions.js';
import { folderOf, listTranscripts } from '../src/transcripts.js';
import { Session } from '../src/session.js';
import { SessionHost } from '../src/host.js';
import { HostServer, type HostServerOptions } from '../src/remote/hostServer.js';
import { socketPath } from '../src/remote/sockets.js';
import { onLines } from '../src/lines.js';
import { initialState } from '../src/store.js';
import { FAKE_BIN, FIXTURES } from './helpers.js';

// The session registry (docs/session-registry.md): the index's lock, open and
// closed, became chains, folders, the scan cache, `binder sessions`' views, and
// the host's `close` request.

const ROOT = join(import.meta.dirname, '..');
const BIN = join(ROOT, 'bin/binder.mjs');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(check: () => boolean, ms = 8000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error('timed out');
    await sleep(20);
  }
}

let cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const f of cleanup.reverse()) await f();
  cleanup = [];
});

// Short: a unix socket path must stay under 104 bytes.
function state(): string {
  const dir = realpathSync(mkdtempSync('/tmp/br-'));
  process.env.BINDER_STATE_DIR = join(dir, 's');
  return dir;
}

const record = (id: string) => readSessions().find((r) => r.id === id);
const ID = (n: number) => `00000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;

function transcript(configDir: string, id: string, cwd: string, prompt: string): string {
  const dir = join(configDir, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${id}.jsonl`);
  writeFileSync(path, JSON.stringify({ type: 'user', cwd, gitBranch: 'main', entrypoint: 'cli', message: { content: prompt } }) + '\n');
  return path;
}

describe('the session index', () => {
  it('keeps every update when several processes write at once', async () => {
    const dir = state();
    const sessions = pathToFileURL(join(ROOT, 'dist/sessions.js')).href;
    const writer = (w: number) =>
      new Promise<void>((done, fail) => {
        const code = `const { upsertSession } = await import(${JSON.stringify(sessions)}); for (let i = 0; i < 25; i++) upsertSession({ id: 'w${w}-' + i, cwd: '/tmp', configDir: '/tmp/c' });`;
        const p = spawn(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, BINDER_STATE_DIR: join(dir, 's') }, stdio: 'inherit' });
        p.on('exit', (c) => (c === 0 ? done() : fail(new Error(`writer ${w} exited ${c}`))));
      });
    await Promise.all([0, 1, 2, 3].map(writer));
    expect(readSessions()).toHaveLength(100);
    expect(existsSync(join(dir, 's', 'sessions.json.lock'))).toBe(false);
  }, 30000);

  it('takes over a lock left by a process that died', () => {
    const dir = state();
    upsertSession({ id: ID(1), cwd: '/tmp', configDir: '/tmp/c' });
    const lock = join(dir, 's', 'sessions.json.lock');
    writeFileSync(lock, '');
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    upsertSession({ id: ID(2), cwd: '/tmp', configDir: '/tmp/c' });
    expect(readSessions().map((r) => r.id)).toEqual([ID(1), ID(2)]);
  });

  it('opens, closes, and follows became to the id a link means now', () => {
    state();
    upsertSession({ id: ID(1), cwd: '/tmp', configDir: '/tmp/c', open: true });
    expect(record(ID(1))?.open).toBe(true);
    // A later update that says nothing about open leaves it open.
    upsertSession({ id: ID(1), cwd: '/tmp', configDir: '/tmp/c', title: 'Named' });
    expect(record(ID(1))?.open).toBe(true);

    upsertSession({ id: ID(2), cwd: '/tmp', configDir: '/tmp/c', open: true });
    closeSession(ID(1), ID(2));
    expect(record(ID(1))).toMatchObject({ became: ID(2) });
    expect(record(ID(1))?.open).toBeUndefined();
    upsertSession({ id: ID(3), cwd: '/tmp', configDir: '/tmp/c', open: true });
    closeSession(ID(2), ID(3));
    expect(resolveSession(ID(1))).toBe(ID(3));
    expect(resolveSession(ID(3))).toBe(ID(3));
    expect(resolveSession('never-seen')).toBe('never-seen');
    // A session binder never ran: nothing to close, nothing added.
    closeSession('never-seen');
    expect(readSessions()).toHaveLength(3);
    // A cycle ends instead of looping.
    closeSession(ID(3), ID(1));
    expect([ID(1), ID(2), ID(3)]).toContain(resolveSession(ID(1)));
  });
});

describe('folders and the scan cache', () => {
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-C', cwd, ...args], { stdio: 'pipe' });

  it("groups a git worktree's sessions under the main repo, everything else under its own folder", () => {
    const dir = state();
    const repo = join(dir, 'repo');
    mkdirSync(join(repo, 'sub'), { recursive: true });
    git(repo, 'init', '-q');
    writeFileSync(join(repo, 'a.txt'), 'a');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'first');
    const tree = join(dir, 'tree');
    git(repo, 'worktree', 'add', '-q', tree);
    mkdirSync(join(tree, 'deep'));

    expect(folderOf(repo)).toBe(repo);
    expect(folderOf(join(repo, 'sub'))).toBe(join(repo, 'sub'));
    expect(folderOf(tree)).toBe(repo);
    expect(folderOf(join(tree, 'deep'))).toBe(repo);
    expect(folderOf(join(dir, 'plain'))).toBe(join(dir, 'plain'));
    expect(folderOf('')).toBe('');
  });

  it('reuses a transcript summary until the file changes, and drops one that is gone', () => {
    const dir = state();
    const config = join(dir, 'claude');
    const path = transcript(config, ID(1), '/private/tmp', 'fix the parser');
    transcript(config, ID(2), '/private/tmp', 'second');
    expect(listTranscripts(config).map((s) => s.prompt).sort()).toEqual(['fix the parser', 'second']);

    // The cached summary is what a second listing returns: the file is not read again.
    const cachePath = join(dir, 's', 'transcripts-cache.json');
    const cache = JSON.parse(readFileSync(cachePath, 'utf8'));
    expect(cache[path].summary).toMatchObject({ id: ID(1), folder: '/private/tmp' });
    cache[path].summary.prompt = 'from the cache';
    writeFileSync(cachePath, JSON.stringify(cache));
    expect(listTranscripts(config).find((s) => s.id === ID(1))?.prompt).toBe('from the cache');

    // A changed file is read again.
    appendFileSync(path, JSON.stringify({ type: 'custom-title', customTitle: 'Parser' }) + '\n');
    expect(listTranscripts(config).find((s) => s.id === ID(1))).toMatchObject({ prompt: 'fix the parser', title: 'Parser' });

    // Another config dir's entries stay when this one is listed.
    const other = join(dir, 'claude-work');
    const otherPath = transcript(other, ID(3), '/private/tmp', 'third');
    listTranscripts(other);
    listTranscripts(config);
    expect(Object.keys(JSON.parse(readFileSync(cachePath, 'utf8')))).toContain(otherPath);

    // A cache that is not JSON is ignored.
    writeFileSync(cachePath, 'not json');
    expect(listTranscripts(config)).toHaveLength(2);
  });
});

describe('binder sessions views', () => {
  it('lists open rows, folders, one folder, resolves a link, and closes', () => {
    const dir = state();
    const config = join(dir, 'claude');
    const a = join(dir, 'a');
    const b = join(dir, 'b');
    mkdirSync(a);
    mkdirSync(b);
    transcript(config, ID(1), a, 'one');
    transcript(config, ID(2), a, 'two');
    transcript(config, ID(3), b, 'three');
    transcript(config, ID(4), b, 'four');
    const env = { ...process.env, BINDER_STATE_DIR: join(dir, 's'), CLAUDE_CONFIG_DIR: config, BINDER_CONFIG: join(dir, 'config.json') };
    const run = (...args: string[]) => execFileSync(process.execPath, [BIN, 'sessions', ...args], { encoding: 'utf8', env, stdio: 'pipe' });
    const binder = (...args: string[]) => JSON.parse(run(...args));
    upsertSession({ id: ID(1), cwd: a, configDir: config, open: true });
    upsertSession({ id: ID(3), cwd: b, configDir: config, open: true });

    const rows = binder() as { id: string; open: boolean; folder: string; agent: string }[];
    expect(rows).toHaveLength(4);
    expect(rows.find((r) => r.id === ID(1))).toMatchObject({ open: true, folder: a, agent: 'claude' });
    expect(rows.find((r) => r.id === ID(2))).toMatchObject({ open: false, folder: a });
    expect((binder('--open') as { id: string }[]).map((r) => r.id).sort()).toEqual([ID(1), ID(3)]);

    const folders = binder('--folders') as { folder: string; open: number; closed: number }[];
    expect(folders.map((f) => [f.folder, f.open, f.closed]).sort()).toEqual([[a, 1, 1], [b, 1, 1]].sort());
    // One folder's rows, open first.
    expect((binder('--folder', a) as { id: string }[]).map((r) => r.id)).toEqual([ID(1), ID(2)]);

    // Archived: closed too, and out of the folder views.
    binder('--archive', ID(3));
    expect((binder('--open') as { id: string }[]).map((r) => r.id)).toEqual([ID(1)]);
    expect((binder('--folders') as { folder: string; open: number; closed: number }[]).find((f) => f.folder === b)).toMatchObject({ open: 0, closed: 1 });

    // Close with no live host clears the flag; an id nobody knows is refused.
    expect(binder('--close', ID(1))).toEqual({ message: 'Closed' });
    expect(binder('--open')).toEqual([]);
    expect(() => run('--close', 'nope')).toThrow(/No session nope/);
    expect(() => run('--close')).toThrow(/needs a session id/);

    closeSession(ID(1), ID(2));
    expect(binder('--resolve', ID(1))).toEqual({ id: ID(2) });
    expect(binder('--resolve', ID(4))).toEqual({ id: ID(4) });
  }, 30000);

  it('--watch prints the open rows, then again when they change', async () => {
    const dir = state();
    const config = join(dir, 'claude');
    mkdirSync(join(dir, 's', 'sock'), { recursive: true });
    upsertSession({ id: ID(1), cwd: dir, configDir: config, open: true });
    const env = { ...process.env, BINDER_STATE_DIR: join(dir, 's'), CLAUDE_CONFIG_DIR: config, BINDER_CONFIG: join(dir, 'config.json'), BINDER_WATCH_BEAT_MS: '50' };
    const p = spawn(process.execPath, [BIN, 'sessions', '--watch'], { env, stdio: ['ignore', 'pipe', 'inherit'] });
    cleanup.push(() => void p.kill());
    const lines: string[][] = [];
    // Empty lines are keep-alives.
    onLines(p.stdout, (line) => line.trim() && lines.push((JSON.parse(line) as { id: string }[]).map((r) => r.id).sort()));
    await until(() => lines.length === 1);
    expect(lines[0]).toEqual([ID(1)]);
    upsertSession({ id: ID(2), cwd: dir, configDir: config, open: true });
    await until(() => lines.length === 2);
    expect(lines[1]).toEqual([ID(1), ID(2)]);
    closeSession(ID(1));
    await until(() => lines.length === 3);
    expect(lines[2]).toEqual([ID(2)]);
  }, 30000);
});

describe('open and closed, from a host', () => {
  function host(id: string, dir: string, opts?: HostServerOptions) {
    process.env.BINDER_CLAUDE_BIN = FAKE_BIN;
    process.env.BINDER_FAKE_FIXTURE = join(FIXTURES, 'two-turns-stdin.jsonl');
    process.env.BINDER_FAKE_DELAY_MS = '150';
    cleanup.push(() => void delete process.env.BINDER_FAKE_DELAY_MS);
    const session = new Session({ sessionId: id, resume: false, cwd: dir, passthrough: [] });
    const h = new SessionHost(session, initialState(id), dir, join(dir, 'claude'));
    const server = new HostServer(h, opts);
    // What `binder` and `binder host` do as they start.
    upsertSession({ id, cwd: dir, configDir: join(dir, 'claude'), open: true });
    session.start();
    cleanup.push(async () => {
      server.close();
      await h.close();
    });
    return { h, server };
  }

  function request(id: string, t: string, fields: Record<string, unknown> = {}): Promise<{ ok: boolean; error?: string }> {
    return new Promise((done) => {
      const socket = connect(socketPath(id));
      cleanup.push(() => void socket.destroy());
      socket.on('error', () => {});
      onLines(socket, (line) => {
        const m = JSON.parse(line);
        if (m.t === 'snapshot') socket.write(JSON.stringify({ t, id: 1, ...fields }) + '\n');
        else if (m.t === 'reply') done(m);
      });
      socket.write(JSON.stringify({ t: 'hello', want: 'attach' }) + '\n');
    });
  }

  it('/clear closes the old session, which became the new one', () => {
    const dir = state();
    const { h } = host(ID(1), dir);
    h.clear();
    const next = h.sessionId;
    expect(next).not.toBe(ID(1));
    expect(record(ID(1))).toMatchObject({ became: next });
    expect(record(ID(1))?.open).toBeUndefined();
    expect(record(next)?.open).toBe(true);
    expect(resolveSession(ID(1))).toBe(next);
  });

  it('a host that ends without being asked to close leaves its session open', async () => {
    const dir = state();
    const { h, server } = host(ID(1), dir);
    server.close();
    await h.close();
    expect(record(ID(1))?.open).toBe(true);
  });

  it('the close request is refused mid-turn unless forced, then closes and ends the host', async () => {
    const dir = state();
    let ended = 0;
    const { h, server } = host(ID(1), dir, { close: () => void ended++ });
    await server.listen();
    h.send('first prompt');
    await until(() => h.busy);
    const refused = await request(ID(1), 'close');
    expect(refused.ok).toBe(false);
    expect(refused.error).toMatch(/Wait for the running turn/);
    expect(record(ID(1))?.open).toBe(true);
    expect(ended).toBe(0);

    await until(() => !h.busy);
    expect((await request(ID(1), 'close')).ok).toBe(true);
    await until(() => ended === 1);
    expect(record(ID(1))?.open).toBeUndefined();
  });

  it('force closes a session mid-turn', async () => {
    const dir = state();
    let ended = 0;
    const { h, server } = host(ID(1), dir, { close: () => void ended++ });
    await server.listen();
    h.send('first prompt');
    await until(() => h.busy);
    expect((await request(ID(1), 'close', { force: true })).ok).toBe(true);
    await until(() => ended === 1);
    expect(record(ID(1))?.open).toBeUndefined();
  });

  it('binder sessions --close asks a live host, which closes and exits', async () => {
    const dir = state();
    const config = join(dir, 'claude');
    const env = { ...process.env, BINDER_STATE_DIR: join(dir, 's'), CLAUDE_CONFIG_DIR: config, BINDER_CONFIG: join(dir, 'config.json'), BINDER_CLAUDE_BIN: FAKE_BIN, BINDER_FAKE_FIXTURE: join(FIXTURES, 'two-turns-stdin.jsonl') };
    const p = spawn(process.execPath, [BIN, 'host', '--session-id', ID(1)], { cwd: dir, env, stdio: 'ignore' });
    let exited = false;
    p.on('exit', () => (exited = true));
    cleanup.push(() => void p.kill());
    await until(() => existsSync(socketPath(ID(1))));
    const binder = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [BIN, 'sessions', ...args], { encoding: 'utf8', env }));
    expect((binder('--open') as { id: string; live: boolean }[]).map((r) => [r.id, r.live])).toEqual([[ID(1), true]]);
    expect(binder('--close', ID(1))).toEqual({ message: 'Closed' });
    await until(() => exited);
    expect(binder('--open')).toEqual([]);
  }, 30000);
});
