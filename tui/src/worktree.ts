import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { binderConfig } from './config.js';

// A session in a new git worktree (binder --worktree, ⌥⏎ in the Mac app's new
// session panel): its own branch and folder, made from the repo the session
// was started in, and removed when the session is archived if nothing in it
// would be lost. config.json's `worktrees` says where (`location`, ~ and
// {repo} filled in, relative to the repo) and what the branch starts with. A
// location inside the repo (".worktrees") is kept out of its status.

export type Worktree = { path: string; branch: string; repo: string };

export const DEFAULT_LOCATION = '../{repo}-worktrees';
export const DEFAULT_PREFIX = 'binder/';

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function stamp(now = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
}

/**
 * Makes the folder a worktree at `path` goes in. One inside the repo is added
 * to .git/info/exclude unless something ignores it already: left untracked, a
 * `git add -A` in the repo would take each worktree for a submodule.
 */
function makeHome(repo: string, path: string): void {
  const home = dirname(path);
  mkdirSync(home, { recursive: true });
  const rel = relative(repo, home);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return;
  try {
    git(repo, 'check-ignore', '-q', `${rel}/`);
  } catch {
    const info = join(git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir'), 'info');
    mkdirSync(info, { recursive: true });
    appendFileSync(join(info, 'exclude'), `/${rel}/\n`);
  }
}

/** Makes a worktree from `cwd`'s repo on a new branch; returns it and the folder to work in (the same place within it as `cwd`). */
export function createWorktree(cwd: string, name?: string, config = binderConfig().worktrees ?? {}): Worktree & { cwd: string } {
  let repo: string;
  try {
    repo = git(cwd, 'rev-parse', '--show-toplevel');
  } catch {
    throw new Error(`Not in a git repo: ${cwd}`);
  }
  const id = (name?.trim() || stamp()).replace(/[^\w.-]+/g, '-');
  const branch = `${config.branchPrefix ?? DEFAULT_PREFIX}${id}`;
  const where = (config.location ?? DEFAULT_LOCATION).replace(/^~(?=$|\/)/, homedir()).replaceAll('{repo}', basename(repo));
  const path = join(resolve(repo, where), id);
  makeHome(repo, path);
  try {
    git(repo, 'worktree', 'add', '-b', branch, path, 'HEAD');
  } catch (e) {
    throw new Error(`git worktree add failed: ${String((e as { stderr?: unknown }).stderr ?? (e as Error).message).trim()}`);
  }
  return { path, branch, repo, cwd: join(path, relative(repo, cwd)) };
}

/** Removes a session's worktree and its branch, unless that would lose work; says what it did. */
export function removeWorktree(w: Worktree): string {
  try {
    git(w.repo, 'worktree', 'remove', w.path);
  } catch {
    return `Kept the worktree ${w.path}: it has changes not committed`;
  }
  try {
    git(w.repo, 'branch', '-d', w.branch);
  } catch {
    return `Removed the worktree; kept the branch ${w.branch}: it is not merged`;
  }
  return `Removed the worktree and the branch ${w.branch}`;
}

/**
 * Where the worktree `name` of the repo `cwd` is in belongs, and the folder to
 * work in there (the same place within it as `cwd`); null when `cwd` is not in
 * a git repo, or in one with no commit yet (nothing to make a worktree of). Unlike createWorktree it is counted from the main checkout, also
 * when `cwd` is in one of its worktrees, so one name is one place. Makes nothing.
 */
export function worktreeTarget(cwd: string, name: string, config = binderConfig().worktrees ?? {}): (Worktree & { cwd: string }) | null {
  let top: string;
  let common: string;
  try {
    [top, common] = git(cwd, 'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir').split('\n');
    git(cwd, 'rev-parse', '--verify', '--quiet', 'HEAD');
  } catch {
    return null;
  }
  const repo = basename(common) === '.git' ? dirname(common) : top;
  const id = name.trim().replace(/[^\w.-]+/g, '-');
  if (!id) return null;
  const where = (config.location ?? DEFAULT_LOCATION).replace(/^~(?=$|\/)/, homedir()).replaceAll('{repo}', basename(repo));
  const path = join(resolve(repo, where), id);
  return { path, branch: `${config.branchPrefix ?? DEFAULT_PREFIX}${id}`, repo, cwd: join(path, relative(top, realpathSync(cwd))) };
}

/**
 * Makes a worktreeTarget's worktree unless it is there already. Its branch is
 * kept if it exists (a worktree that was removed); a new one starts at the main
 * checkout's HEAD and records the branch that was on as `branch.<name>.binder-base`,
 * for whoever merges it back.
 */
export function ensureWorktree(w: Worktree): void {
  if (existsSync(w.path)) return;
  makeHome(w.repo, w.path);
  try {
    // Forget a worktree whose folder was deleted by hand; its path is taken otherwise.
    git(w.repo, 'worktree', 'prune');
    if (git(w.repo, 'branch', '--list', w.branch)) {
      git(w.repo, 'worktree', 'add', w.path, w.branch);
      return;
    }
    git(w.repo, 'worktree', 'add', '-b', w.branch, w.path, 'HEAD');
    const base = git(w.repo, 'branch', '--show-current');
    if (base) git(w.repo, 'config', `branch.${w.branch}.binder-base`, base);
  } catch (e) {
    throw new Error(`git worktree add failed: ${String((e as { stderr?: unknown }).stderr ?? (e as Error).message).trim()}`);
  }
}
