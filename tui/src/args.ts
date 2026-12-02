import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { logPath, replay } from './eventLog.js';
import { findTranscript, replayTranscript } from './transcripts.js';
import { findSession, latestSessionForCwd, upsertSession } from './sessions.js';
import { createWorktree } from './worktree.js';
import { loadCachedUsage } from './statusline.js';
import type { State } from './store.js';
import { Session, type Agent, type AgentSession } from './session.js';
import { CodexSession } from './codex/session.js';
import { binderConfig } from './config.js';
import { childEnv, codexHome, configDir } from './paths.js';

// Command-line arguments and the session state a launch starts from, shared by
// the TUI (cli.tsx) and the headless host (remote/cli.ts).

export const USAGE = `BinderTUI: one headless Claude Code session, in tabs

  binder                     start a new session
  binder <session-id>        resume a session
  binder -r, --resume <id>   resume a session
  binder -c, --continue      resume the latest binder session started in this directory
  binder --session-id <id>   start a new session with this id
  binder --draft <text>      start with <text> in the prompt, unsent
  binder -r <id> --fork-session
                             continue a session as a new one (the original stays as it was)
  binder --codex             start a Codex session instead of a Claude Code one
  binder --worktree [name]   start a new session in a new git worktree of this repo
                             (config.json worktrees: location, branchPrefix)
  binder -- <claude args>    pass flags to claude (e.g. binder -- --model opus)
  binder --codex -- <args>   --model, --permission-mode, or codex app-server flags (-c key=value)

Remote control (docs/remote-protocol.md):
  binder host [args]         run a session with no UI, for remote clients
  binder start [--cwd <dir>] --session-id|--resume <id> [-- <claude args>]
                             make sure a host runs the session (over SSH, in the login session)
  binder attach <id>         connect stdin and stdout to a live session's host socket
  binder serve               the gateway: connect to the relay and serve enrolled clients
  binder sessions            list sessions (live ones first) as JSON, for the Mac app
  binder sessions --search <text>
                             the sessions whose prompts or replies hold <text>, with a snippet
  binder sessions --archive <id>, --unarchive <id>
                             move a session out of the lists, or back
  binder worktree <name>     the git worktree of that name for this folder's repo, made if it
                             is not there, as JSON ({path, branch, repo, cwd}); null outside a repo
  binder schedule [command]  scheduled tasks, as JSON: list (the default), add [--when <when>]
                             [--cwd <dir>] [--name <name>] [--mode <mode>] -- <prompt>,
                             remove|pause|resume|run <id>, history [id], tick (starts the due ones)
  binder remote <command>    init, enroll <key> [name], revoke <name>, status
`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseArgs(
  argv: string[],
  cwd: string,
): Launch | { error: string } {
  const dash = argv.indexOf('--');
  const own = dash === -1 ? argv : argv.slice(0, dash);
  const passthrough = dash === -1 ? [] : argv.slice(dash + 1);
  if (own.includes('-h') || own.includes('--help')) return { error: USAGE };

  let sessionId: string | undefined;
  let resume = false;
  let draft: string | undefined;
  let fork = false;
  let codex = false;
  let worktree: string | undefined;
  for (let i = 0; i < own.length; i++) {
    const a = own[i];
    if (a === '-r' || a === '--resume') {
      sessionId = own[++i];
      resume = true;
    } else if (a === '-c' || a === '--continue') {
      const latest = latestSessionForCwd(cwd);
      if (!latest) return { error: `No binder session recorded for ${cwd}` };
      sessionId = latest.id;
      resume = true;
    } else if (a === '--session-id') {
      sessionId = own[++i];
      if (!sessionId || !UUID.test(sessionId)) return { error: `Session id must be a UUID, got: ${sessionId ?? '(none)'}` };
      resume = false;
    } else if (a === '--fork-session') {
      fork = true;
    } else if (a === '--codex') {
      codex = true;
    } else if (a === '--worktree' || a === '-w') {
      // An optional name: the next word, unless it is a flag or a session id.
      const next = own[i + 1];
      worktree = next !== undefined && !next.startsWith('-') && !UUID.test(next) ? (i++, next) : '';
    } else if (a === '--draft') {
      draft = own[++i];
      if (draft === undefined) return { error: '--draft needs the text to put in the prompt' };
    } else if (UUID.test(a)) {
      sessionId = a;
      resume = true;
    } else {
      return { error: `Unknown argument: ${a}\n\n${USAGE}` };
    }
  }
  if (resume && (!sessionId || !UUID.test(sessionId))) return { error: `Session id must be a UUID, got: ${sessionId ?? '(none)'}` };
  if (fork && !resume) return { error: '--fork-session needs a session to fork: binder -r <id> --fork-session' };
  if (worktree !== undefined && (resume || fork)) return { error: '--worktree starts a new session; it cannot resume one' };
  // A session binder ran keeps its agent; a new one takes --codex or config.json's agent.
  const known = sessionId ? findSession(sessionId)?.agent : undefined;
  const agent: Agent = known ?? (codex || (!resume && binderConfig().agent === 'codex') ? 'codex' : 'claude');
  const which = agent === 'codex' ? { agent } : {};
  if (fork) return { sessionId: randomUUID(), resume: true, forkFrom: sessionId, ...(draft !== undefined && { draft }), ...which, passthrough };
  return { sessionId: sessionId ?? randomUUID(), resume, ...(draft !== undefined && { draft }), ...(worktree !== undefined && { worktree }), ...which, passthrough };
}

/** --worktree: makes the worktree, moves there, and records it with the session; returns the folder to work in. */
export function enterWorktree(launch: Launch, cwd: string): string {
  if (launch.worktree === undefined) return cwd;
  const w = createWorktree(cwd, launch.worktree || undefined);
  process.chdir(w.cwd);
  upsertSession({ id: launch.sessionId, cwd: w.cwd, configDir: configDir(childEnv(w.cwd)), worktree: { path: w.path, branch: w.branch, repo: w.repo } });
  return w.cwd;
}

// The model shown before the first turn: the --model flag, else settings.json's default.
export function requestedModel(passthrough: string[]): string | undefined {
  const i = passthrough.indexOf('--model');
  return i >= 0 ? passthrough[i + 1] : undefined;
}

export function defaultModel(cfg: string): string | undefined {
  try {
    const settings = JSON.parse(readFileSync(join(cfg, 'settings.json'), 'utf8'));
    return typeof settings.model === 'string' ? settings.model : undefined;
  } catch {
    return undefined;
  }
}

// agent is absent for Claude Code.
// `worktree`: start in a new git worktree ('' lets binder name it).
export type Launch = { sessionId: string; resume: boolean; draft?: string; forkFrom?: string; agent?: Agent; worktree?: string; passthrough: string[] };

/** The session a launch runs: Claude Code's, or Codex's. */
export function sessionFor({ sessionId, resume, passthrough, forkFrom, agent }: Launch, cwd: string): AgentSession {
  const opts = { sessionId, resume, cwd, passthrough, forkFrom };
  return agent === 'codex' ? new CodexSession(opts) : new Session(opts);
}

/** Where the launch's agent keeps its account: Claude Code's config dir, or CODEX_HOME. */
export function launchConfigDir({ agent }: Launch, cwd: string): string {
  return agent === 'codex' ? codexHome() : configDir(childEnv(cwd));
}

/** The tabs to show at launch: binder's own log, else Claude Code's transcript for a session binder never ran. */
export function initialStateFor({ sessionId, resume, forkFrom, passthrough }: Launch, cwd: string, cfg: string): State {
  // A fork starts from a copy of the original's log.
  if (forkFrom && existsSync(logPath(forkFrom))) copyFileSync(logPath(forkFrom), logPath(sessionId));
  const source = forkFrom ?? sessionId;
  const transcript = resume && !existsSync(logPath(sessionId)) ? findTranscript(cfg, source) : undefined;
  const initial = transcript ? { ...replayTranscript(source, transcript), sessionId } : replay(sessionId);
  if (!initial.usage) initial.usage = loadCachedUsage(cfg);
  if (!initial.cwd) initial.cwd = cwd;
  if (!initial.model) initial.model = requestedModel(passthrough) ?? defaultModel(cfg);
  return initial;
}
