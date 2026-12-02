import { statSync, watch } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SessionHost } from '../host.js';
import { findSession, readSessions, resolveSession, upsertSession } from '../sessions.js';
import { archiveSession, archivedIds } from '../archive.js';
import { searchSessions } from '../search.js';
import { findTranscript, listTranscripts } from '../transcripts.js';
import { logPath } from '../eventLog.js';
import { knownConfigDirs, stateDir } from '../paths.js';
import { USAGE, enterWorktree, initialStateFor, launchConfigDir, parseArgs, sessionFor } from '../args.js';
import { HostServer } from './hostServer.js';
import { liveElsewhere, socketDir } from './sockets.js';
import { expandHome, remoteCommand } from './config.js';
import { closeAnywhere, folderRows, hostInfo, inFolder, listSessions, serve } from './serve.js';
import { attachMain, startMain } from './start.js';
import { ensureWorktree, worktreeTarget } from '../worktree.js';

// Entry for the commands that need no terminal UI: `binder host`, `binder
// start`, `binder attach`, `binder serve`, `binder sessions`, `binder remote ...`
// (bin/binder.mjs routes them here).

// A host nobody watches and that has nothing to do exits after this long.
const IDLE_MS = Number(process.env.BINDER_HOST_IDLE_MS ?? 15 * 60 * 1000);

// Each build rewrites every file of binder, this one included, so a change in
// its modification time means the host runs code older than what is installed.
const CODE = fileURLToPath(import.meta.url);
const builtAt = (): number | undefined => {
  try {
    return statSync(CODE).mtimeMs;
  } catch {
    return undefined; // mid-build
  }
};

async function hostMain(argv: string[]): Promise<void> {
  const parsed = parseArgs(argv, process.cwd());
  if ('error' in parsed) {
    process.stderr.write(parsed.error.endsWith('\n') ? parsed.error : parsed.error + '\n');
    process.exit(parsed.error === USAGE ? 0 : 1);
  }
  // --worktree: the session starts in a new worktree (enterWorktree moves there).
  const cwd = enterWorktree(parsed, process.cwd());
  const other = liveElsewhere(parsed.sessionId);
  if (other) {
    process.stderr.write(`Session ${parsed.sessionId} is already open in another binder (pid ${other}).\n`);
    process.exit(1);
  }
  const cfg = launchConfigDir(parsed, cwd);
  const session = sessionFor(parsed, cwd);
  const host = new SessionHost(session, initialStateFor(parsed, cwd, cfg), cwd, cfg);
  // A host never closes its session itself (idle, restart, signals); only a `close` request does, before this.
  const server = new HostServer(host, { restart: () => shutdown('restart'), close: () => shutdown('close') });
  upsertSession({ id: parsed.sessionId, cwd, configDir: cfg, agent: session.agent, open: true });
  session.start();
  await server.listen();
  process.stdout.write(`${new Date().toISOString()} hosting ${parsed.sessionId} in ${cwd} (pid ${process.pid})\n`);

  let closing = false;
  const shutdown = async (why: string) => {
    if (closing) return;
    closing = true;
    process.stdout.write(`${new Date().toISOString()} stopping: ${why}\n`);
    // A restart lets claude exit before the viewers hear the host ended, so
    // the host that replaces this one can start claude on the session at once.
    if (why === 'restart') await host.close().catch(() => {});
    server.close();
    void host.close().finally(() => process.exit(0));
  };
  const started = builtAt();
  setInterval(() => {
    const now = builtAt();
    if (started !== undefined && now !== undefined && now !== started) server.markOutdated();
  }, Math.min(30000, IDLE_MS)).unref();
  let idleSince = Date.now();
  setInterval(() => {
    if (server.viewerCount || host.busy || host.state.question) idleSince = Date.now();
    else if (Date.now() - idleSince > IDLE_MS) shutdown('idle');
  }, Math.min(60000, IDLE_MS)).unref();
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGHUP', () => shutdown('SIGHUP'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

// `binder sessions`: every session (listSessions), live ones first, archived
// ones marked, as JSON for the Mac app and other clients. `--search <text>`
// lists the ones whose prompts or replies hold it, with a snippet ([{id,
// snippet}]); `--archive <id>` and `--unarchive <id>` move one out of the lists
// or back. The registry views (docs/session-registry.md): `--open`,
// `--folders`, `--folder PATH`, `--close ID [--force]`, `--resolve ID`, `--watch`.
const SESSIONS_FLAGS = ['--search', '--archive', '--unarchive', '--open', '--folders', '--folder', '--close', '--resolve', '--watch'];
const NEEDS_ARG = ['--archive', '--unarchive', '--folder', '--close', '--resolve'];

async function sessionsMain(argv: string[]): Promise<void> {
  const [flag, arg] = argv;
  const out = (v: unknown): void => void process.stdout.write(JSON.stringify(v) + '\n');
  // An error as JSON too ({error}), besides the exit code and stderr.
  const refuse = (error: string): Error => (out({ error }), new Error(error));
  if (flag !== undefined && !SESSIONS_FLAGS.includes(flag)) throw refuse(`Unknown: binder sessions ${flag} (--search TEXT, --archive ID, --unarchive ID, --open, --folders, --folder PATH, --close ID [--force], --resolve ID, --watch)`);
  if (NEEDS_ARG.includes(flag) && !arg) throw refuse(`binder sessions ${flag} needs a ${flag === '--folder' ? 'folder' : 'session id'}`);
  const dirs = knownConfigDirs();
  // Only a session binder or Claude Code knows: a mistyped id is not kept.
  const known = (id: string) => Boolean(findSession(id) || dirs.some((d) => findTranscript(d, id)));
  if (flag === '--archive' || flag === '--unarchive') {
    if (!known(arg) && !(flag === '--unarchive' && archivedIds().has(arg))) throw refuse(`No session ${arg}`);
    return out({ message: archiveSession(arg, flag === '--archive') });
  }
  if (flag === '--search') {
    const transcripts = dirs.flatMap((d) => listTranscripts(d)).sort((a, b) => b.modified - a.modified);
    const ids = new Set(transcripts.map((t) => t.id));
    // Binder's own sessions with no Claude Code transcript (Codex) search their event logs.
    const own = readSessions().filter((r) => !ids.has(r.id)).map((r) => ({ id: r.id, path: logPath(r.id) }));
    return out(await searchSessions([...transcripts.slice(0, 400), ...own], arg ?? ''));
  }
  if (flag === '--resolve') return out({ id: resolveSession(arg) });
  if (flag === '--close') {
    if (!(await hostInfo(arg)) && !known(arg)) throw refuse(`No session ${arg}`);
    try {
      await closeAnywhere(arg, argv[2] === '--force');
    } catch (e) {
      throw refuse((e as Error).message);
    }
    return out({ message: 'Closed' });
  }
  if (flag === '--watch') return watchOpen(dirs);
  const rows = await listSessions(undefined, { configDirs: dirs, includeArchived: true });
  if (flag === '--open') return out(rows.filter((r) => r.open));
  if (flag === '--folder') return out(inFolder(rows, resolve(expandHome(arg))));
  if (flag === '--folders') return out(folderRows(rows));
  out(rows);
}

const WATCH_POLL_MS = 3000;
const WATCH_BEAT_MS = Number(process.env.BINDER_WATCH_BEAT_MS ?? 20000);

// `binder sessions --watch`: the open rows as one JSON line, then another
// whenever they change: on a change to the index or the socket dir, and every
// few seconds for running state. Empty lines in between are keep-alives. Runs
// until its stdout closes (works over SSH).
function watchOpen(dirs: string[]): Promise<void> {
  let last = '';
  let checking = false;
  let again = false;
  const check = async (): Promise<void> => {
    if (checking) return void (again = true);
    checking = true;
    try {
      const rows = (await listSessions(undefined, { configDirs: dirs, includeArchived: true })).filter((r) => r.open);
      // A live row's lastUsedAt is the time of asking; it alone is no change.
      const key = JSON.stringify(rows.map((r) => (r.live ? { ...r, lastUsedAt: '' } : r)));
      if (key !== last) {
        last = key;
        process.stdout.write(JSON.stringify(rows) + '\n');
      }
    } finally {
      checking = false;
      if (again) {
        again = false;
        void check();
      }
    }
  };
  let timer: NodeJS.Timeout | undefined;
  const soon = () => {
    clearTimeout(timer);
    timer = setTimeout(() => void check(), 150);
  };
  // The index is renamed into place, so its folder is watched, not the file.
  watch(stateDir(), (_e, name) => {
    if (name === null || name === 'sessions.json') soon();
  });
  watch(socketDir(), soon);
  setInterval(() => void check(), WATCH_POLL_MS);
  // A closed pipe only shows on a write, so an empty line goes out now and then: a reader that went away ends this.
  setInterval(() => process.stdout.write('\n'), WATCH_BEAT_MS);
  process.stdout.on('error', () => process.exit(0));
  void check();
  return new Promise(() => {});
}

// `binder schedule`: scheduled tasks (schedule.ts), as JSON for the Mac app.
//   binder schedule [list]                       the tasks, each with its next run and last run
//   binder schedule add [--when W] [--cwd DIR] [--name N] [--mode M] -- PROMPT
//                                                (no --when: the prompt starts with it, as /schedule's does)
//   binder schedule remove|pause|resume|run ID
//   binder schedule history [ID]                 the runs, newest first
//   binder schedule tick                         starts the tasks that are due
async function scheduleMain(argv: string[]): Promise<void> {
  const [sub = 'list', ...rest] = argv;
  const out = (v: unknown): void => void process.stdout.write(JSON.stringify(v) + '\n');
  const { loadSchedules, addSchedule, removeSchedule, pauseSchedule, runNow, tick, nextFor, describeWhen, splitWhen } = await import('../schedule.js');
  if (sub === 'list') {
    const { schedules, runs } = loadSchedules();
    return out(schedules.map((s) => ({ ...s, describe: describeWhen(s.when), next: nextFor(s)?.getTime() ?? null, lastRun: [...runs].reverse().find((r) => r.scheduleId === s.id) ?? null })));
  }
  if (sub === 'add') {
    const dash = rest.indexOf('--');
    const own = dash === -1 ? rest : rest.slice(0, dash);
    const opt = (name: string) => {
      const i = own.indexOf(name);
      return i === -1 ? undefined : own[i + 1];
    };
    let when = opt('--when');
    let prompt = dash === -1 ? '' : rest.slice(dash + 1).join(' ');
    if (!when) {
      const split = splitWhen(prompt);
      if (!split) throw new Error('Start with when it runs, then the prompt: daily 9:00, weekdays 17:30, mon,thu 8:00, hourly, every 15m, or a cron line');
      ({ when, prompt } = split);
    }
    return out(addSchedule({ when, cwd: resolve(expandHome(opt('--cwd') ?? process.cwd())), name: opt('--name'), mode: opt('--mode'), prompt }));
  }
  const [id] = rest;
  if (sub === 'remove') return out(removeSchedule(id ?? ''));
  if (sub === 'pause' || sub === 'resume') return out(pauseSchedule(id ?? '', sub === 'pause'));
  if (sub === 'run') return out(await runNow(id ?? ''));
  if (sub === 'history') return out([...loadSchedules().runs].reverse().filter((r) => !id || r.scheduleId === id));
  if (sub === 'tick') return out(await tick());
  throw new Error(`Unknown: binder schedule ${sub} (list, add, remove, pause, resume, run, history, tick)`);
}

/** `binder worktree <name>`: the worktree of that name for this folder's repo, made if needed, as JSON; null outside a git repo or in one with no commit yet. */
function worktreeMain(argv: string[]): void {
  if (argv.length !== 1 || argv[0].startsWith('-')) throw new Error('Usage: binder worktree <name>');
  const w = worktreeTarget(process.cwd(), argv[0]);
  if (w) ensureWorktree(w);
  process.stdout.write(JSON.stringify(w) + '\n');
}

export async function remoteMain(argv: string[]): Promise<void> {
  const [cmd, ...rest] = argv;
  try {
    if (cmd === 'host') return await hostMain(rest);
    if (cmd === 'start') return await startMain(rest);
    if (cmd === 'attach') return attachMain(rest);
    if (cmd === 'serve') return serve();
    if (cmd === 'sessions') return await sessionsMain(rest);
    if (cmd === 'remote') return remoteCommand(rest);
    if (cmd === 'schedule') return await scheduleMain(rest);
    if (cmd === 'worktree') return worktreeMain(rest);
  } catch (e) {
    process.stderr.write(`${(e as Error).message}\n`);
    process.exit(1);
  }
}
