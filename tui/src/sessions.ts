import { closeSync, existsSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stateDir, STATE_FILE_MODE } from './paths.js';
import type { Agent } from './session.js';
import type { SessionSummary } from './transcripts.js';
import { logPath } from './eventLog.js';
import type { Worktree } from './worktree.js';

export type SessionRecord = {
  id: string;
  cwd: string;
  configDir: string;
  createdAt: string;
  lastUsedAt: string;
  firstPrompt?: string;
  // The session's name (/rename, /fork's title), once it has one.
  title?: string;
  // Absent for Claude Code sessions, which predate the field.
  agent?: Agent;
  // A Codex session's thread, which Codex names itself (binder's id is its own).
  threadId?: string;
  // The worktree binder made for it (binder --worktree); archiving removes it.
  worktree?: Worktree;
  // Open on every surface until closed on any (docs/session-registry.md); absent means closed.
  open?: boolean;
  // The id this session turned into in place (/clear, /fork), for links held outside binder.
  became?: string;
};

function indexPath(): string {
  return join(stateDir(), 'sessions.json');
}

export function readSessions(): SessionRecord[] {
  const p = indexPath();
  if (!existsSync(p)) return [];
  try {
    const parsed = JSON.parse(readFileSync(p, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

// A lock older than this was left by a process that died holding it.
const LOCK_STALE_MS = 5000;
const pause = new Int32Array(new SharedArrayBuffer(4));

// Several hosts write the index (every prompt, every title), so each change
// holds a lock file while it reads, applies, and renames a new index into place.
export function updateSessions<T>(fn: (all: SessionRecord[]) => T): T {
  const index = indexPath();
  const lock = index + '.lock';
  for (;;) {
    try {
      closeSync(openSync(lock, 'wx', STATE_FILE_MODE));
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    try {
      if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) unlinkSync(lock);
    } catch {
      // released meanwhile
    }
    Atomics.wait(pause, 0, 0, 5);
  }
  try {
    const all = readSessions();
    const result = fn(all);
    const tmp = `${index}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(all, null, 2) + '\n', { mode: STATE_FILE_MODE });
    renameSync(tmp, index);
    return result;
  } finally {
    unlinkSync(lock);
  }
}

export function upsertSession(update: Pick<SessionRecord, 'id' | 'cwd' | 'configDir'> & Partial<Pick<SessionRecord, 'firstPrompt' | 'title' | 'agent' | 'threadId' | 'worktree' | 'open'>>): void {
  const now = new Date().toISOString();
  updateSessions((all) => {
    const existing = all.find((s) => s.id === update.id);
    if (existing) {
      existing.lastUsedAt = now;
      existing.cwd = update.cwd;
      existing.configDir = update.configDir;
      if (update.firstPrompt && !existing.firstPrompt) existing.firstPrompt = update.firstPrompt;
      if (update.title) existing.title = update.title;
      if (update.agent) existing.agent = update.agent;
      if (update.threadId) existing.threadId = update.threadId;
      if (update.worktree) existing.worktree = update.worktree;
      if (update.open) existing.open = true;
    } else {
      all.push({ ...update, createdAt: now, lastUsedAt: now });
    }
  });
}

/** Closes a session (nothing to do for one binder never ran); `became` is the id it turned into in place. */
export function closeSession(id: string, became?: string): void {
  updateSessions((all) => {
    const r = all.find((s) => s.id === id);
    if (!r) return;
    delete r.open;
    if (became) r.became = became;
  });
}

/** The end of `id`'s became chain: the session a link to `id` means now (`id` itself if it never changed). */
export function resolveSession(id: string): string {
  const became = new Map(readSessions().flatMap((r) => (r.became ? [[r.id, r.became] as const] : [])));
  const seen = new Set([id]);
  let at = id;
  // A cycle (an id reused by hand) stops at the last id not seen before.
  for (let next = became.get(at); next && !seen.has(next); next = became.get(at)) {
    seen.add(next);
    at = next;
  }
  return at;
}

export function latestSessionForCwd(cwd: string): SessionRecord | undefined {
  return readSessions()
    .filter((s) => s.cwd === cwd)
    .sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt))[0];
}

export function findSession(id: string): SessionRecord | undefined {
  return readSessions().find((s) => s.id === id);
}

/** Binder's own Codex sessions, newest first, for /resume in a Codex session (each has an event log to replay). */
export function codexSessions(): SessionSummary[] {
  return readSessions()
    .filter((s) => s.agent === 'codex' && s.firstPrompt)
    .map((s) => ({ id: s.id, path: logPath(s.id), cwd: s.cwd, prompt: s.firstPrompt!, ...(s.title && { title: s.title }), modified: Date.parse(s.lastUsedAt) }))
    .sort((a, b) => b.modified - a.modified);
}
