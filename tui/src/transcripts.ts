import { closeSync, copyFileSync, cpSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { basename, dirname, join, resolve } from 'node:path';
import type { ClaudeEvent } from './events.js';
import { initialState, reduce, type State } from './store.js';
import { stateDir, STATE_FILE_MODE } from './paths.js';

// Claude Code's own session transcripts (<config>/projects/<dir>/<id>.jsonl),
// for /resume across projects, worktrees and branches, and for showing a
// session binder never ran.

export type SessionSummary = {
  id: string;
  path: string;
  cwd: string;
  branch?: string;
  prompt: string;
  // The session's name (/rename, claude -n), when it has one.
  title?: string;
  modified: number;
  // How Claude Code was started: 'cli' interactive, 'sdk-cli' headless (binder, scripts, hooks).
  entrypoint?: string;
  // The folder it is listed under (folderOf), when listed.
  folder?: string;
};

const HEAD_BYTES = 64 * 1024;

function readAt(path: string, position: number): string {
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(HEAD_BYTES);
    const n = readSync(fd, buf, 0, HEAD_BYTES, position);
    return buf.subarray(0, n).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

// The latest custom-title line in `text`. Claude Code appends one on /rename
// and repeats it every few dozen lines, so the end of the file has the current name.
function lastTitle(text: string): string | undefined {
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"custom-title"')) continue;
    try {
      const e = JSON.parse(lines[i]) as { type?: string; customTitle?: unknown };
      if (e.type === 'custom-title' && typeof e.customTitle === 'string' && e.customTitle.trim()) return e.customTitle.trim();
    } catch {
      // a line cut off where the read began
    }
  }
  return undefined;
}

type TranscriptLine = {
  type?: string;
  entrypoint?: string;
  isMeta?: boolean;
  isSidechain?: boolean;
  cwd?: string;
  gitBranch?: string;
  timestamp?: string;
  uuid?: string;
  message?: { content?: unknown };
};

// The text a user typed, or "/name args" for a slash command; undefined for
// tool results and Claude Code's own injected messages.
export function promptText(content: unknown): string | undefined {
  let text: string | undefined;
  if (typeof content === 'string') text = content;
  else if (Array.isArray(content)) {
    if (content.some((c) => c?.type === 'tool_result')) return undefined;
    text = content.filter((c) => c?.type === 'text').map((c) => String(c.text)).join('\n') || undefined;
  }
  if (!text) return undefined;
  const cmd = /<command-name>([^<]*)<\/command-name>/.exec(text);
  if (cmd) {
    const args = /<command-args>([^<]*)<\/command-args>/.exec(text)?.[1]?.trim();
    return cmd[1].trim() + (args ? ' ' + args : '');
  }
  if (/^<(local-command|bash-|system-reminder|command-message)/.test(text.trim())) return undefined;
  return text;
}

export function summarize(path: string): SessionSummary | undefined {
  let cwd = '';
  let branch: string | undefined;
  let prompt: string | undefined;
  let entrypoint: string | undefined;
  const head = readAt(path, 0);
  for (const line of head.split('\n')) {
    let e: TranscriptLine;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    cwd ||= e.cwd ?? '';
    branch ||= e.gitBranch;
    entrypoint ||= e.entrypoint;
    if (!prompt && e.type === 'user' && !e.isMeta && !e.isSidechain) prompt = promptText(e.message?.content);
    if (cwd && prompt) break;
  }
  if (!prompt) return undefined;
  const { size, mtimeMs } = statSync(path);
  const title = (size > HEAD_BYTES ? lastTitle(readAt(path, size - HEAD_BYTES)) : undefined) ?? lastTitle(head);
  return { id: basename(path, '.jsonl'), path, cwd, branch, prompt, ...(title && { title }), modified: mtimeMs, entrypoint };
}

/**
 * The folder a session in `cwd` is grouped under: for a git worktree, its main
 * repo's root, read from the worktree's `.git` file ("gitdir: <repo>/.git/worktrees/<name>")
 * without running git; otherwise `cwd` itself.
 */
export function folderOf(cwd: string): string {
  if (!cwd) return cwd;
  for (let dir = cwd; ; dir = dirname(dir)) {
    let text: string | undefined;
    try {
      if (statSync(join(dir, '.git')).isDirectory()) return cwd;
      text = readFileSync(join(dir, '.git'), 'utf8');
    } catch {
      // no .git here
    }
    if (text !== undefined) {
      const gitdir = /^gitdir:\s*(.+)$/m.exec(text)?.[1]?.trim();
      const m = gitdir && /^(.*)\/\.git\/worktrees\/[^/]+\/?$/.exec(resolve(dir, gitdir));
      return m ? m[1] : cwd;
    }
    if (dirname(dir) === dir) return cwd;
  }
}

// Each transcript's summary (null: nothing to list) and folder, by path, reused
// while the file's size and mtime are unchanged. A cache: written atomically, no lock.
type CacheEntry = { size: number; mtimeMs: number; summary: SessionSummary | null };
const cachePath = () => join(stateDir(), 'transcripts-cache.json');

function readCache(): Record<string, CacheEntry> {
  try {
    const parsed = JSON.parse(readFileSync(cachePath(), 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function listTranscripts(configDir: string): SessionSummary[] {
  const root = join(configDir, 'projects');
  const out: SessionSummary[] = [];
  let dirs: string[] = [];
  try {
    dirs = readdirSync(root);
  } catch {
    return out;
  }
  const cache = readCache();
  // This dir's entries are rebuilt from what is on disk; other config dirs' are kept.
  const next: Record<string, CacheEntry> = Object.fromEntries(Object.entries(cache).filter(([p]) => !p.startsWith(root + '/')));
  let changed = false;
  for (const d of dirs) {
    let files: string[] = [];
    try {
      files = readdirSync(join(root, d)).filter((f) => f.endsWith('.jsonl'));
    } catch {
      continue;
    }
    for (const f of files) {
      const path = join(root, d, f);
      try {
        const { size, mtimeMs } = statSync(path);
        let entry = cache[path];
        if (entry?.size !== size || entry.mtimeMs !== mtimeMs) {
          const s = summarize(path);
          entry = { size, mtimeMs, summary: s ? { ...s, folder: folderOf(s.cwd) } : null };
          changed = true;
        }
        next[path] = entry;
        if (entry.summary) out.push(entry.summary);
      } catch {
        // unreadable transcript
      }
    }
  }
  if (changed || Object.keys(next).length !== Object.keys(cache).length) {
    try {
      const tmp = `${cachePath()}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(next), { mode: STATE_FILE_MODE });
      renameSync(tmp, cachePath());
    } catch {
      // the next listing scans again
    }
  }
  return out.sort((a, b) => b.modified - a.modified);
}

// Where Claude Code keeps a session's transcript, whichever project it is in.
export function findTranscript(configDir: string, sessionId: string): string | undefined {
  const root = join(configDir, 'projects');
  try {
    for (const d of readdirSync(root)) {
      const p = join(root, d, `${sessionId}.jsonl`);
      if (existsSync(p)) return p;
    }
  } catch {
    // no projects yet
  }
  return undefined;
}

// A session's transcript in configDir, copied there first from the first of
// `others` that has it when configDir does not: a session that ran under
// another account (a CLAUDE_CONFIG_DIR binder inherited) keeps its history
// when it resumes under the one its folder uses. Its subagent transcripts and
// file checkpoints (for /rewind) come too. The original stays where it was.
export function adoptTranscript(configDir: string, sessionId: string, others: string[]): string | undefined {
  const found = findTranscript(configDir, sessionId);
  if (found) return found;
  for (const other of others.filter((d) => d !== configDir)) {
    const src = findTranscript(other, sessionId);
    if (!src) continue;
    const project = join(configDir, 'projects', basename(dirname(src)));
    mkdirSync(project, { recursive: true, mode: 0o700 });
    const sidecar = join(dirname(src), sessionId);
    if (existsSync(sidecar)) cpSync(sidecar, join(project, sessionId), { recursive: true });
    const history = join(other, 'file-history', sessionId);
    if (existsSync(history)) cpSync(history, join(configDir, 'file-history', sessionId), { recursive: true });
    // The transcript last, so a copy cut short is not found and is tried again.
    copyFileSync(src, join(project, `${sessionId}.jsonl`));
    return join(project, `${sessionId}.jsonl`);
  }
  return undefined;
}

// The checkout directories of the repo `cwd` is in (main tree and worktrees).
export function worktreePaths(cwd: string): string[] {
  try {
    const out = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return out.split('\n').filter((l) => l.startsWith('worktree ')).map((l) => l.slice('worktree '.length));
  } catch {
    return [cwd];
  }
}

export function currentBranch(cwd: string): string | undefined {
  try {
    return execFileSync('git', ['branch', '--show-current'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || undefined;
  } catch {
    return undefined;
  }
}

// Tabs for a session binder has no log of: the whole conversation in one tab,
// one turn per prompt, as it was in Claude Code.
export function replayTranscript(sessionId: string, path: string): State {
  let state = initialState(sessionId);
  if (!existsSync(path)) return state;
  let turnStart = 0;
  let last = 0;
  const finish = () => {
    if (state.running === null) return;
    const ev = { type: 'result', subtype: 'success', is_error: false, duration_ms: Math.max(0, last - turnStart), num_turns: 1 } as ClaudeEvent;
    state = reduce(state, { type: 'event', event: ev });
  };
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    let e: TranscriptLine;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (e.isSidechain || (e.type !== 'user' && e.type !== 'assistant')) continue;
    const at = e.timestamp ? Date.parse(e.timestamp) : last;
    const prompt = e.type === 'user' && !e.isMeta ? promptText(e.message?.content) : undefined;
    if (prompt !== undefined) {
      finish();
      if (!state.tabs.length) {
        state = reduce(state, { type: 'submit', prompt });
        state = reduce(state, { type: 'sent', tabId: state.tabs[0].id, uuid: e.uuid });
      } else {
        state = reduce(state, { type: 'followup', tabId: state.tabs[0].id, prompt });
        state = reduce(state, { type: 'sent', tabId: state.tabs[0].id, uuid: e.uuid });
      }
      turnStart = at;
      if (at) state = reduce(state, { type: 'input', at });
    } else if (!e.isMeta && state.running !== null) {
      state = reduce(state, { type: 'event', event: { type: e.type, message: e.message, parent_tool_use_id: null } as ClaudeEvent });
    }
    last = at;
  }
  finish();
  return state;
}
