import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { chmodSync, mkdirSync } from 'node:fs';
import { binderConfig, type BinderConfig } from './config.js';

// Where binder keeps its own state (event logs, session index, cached usage).
// It holds full transcripts, so it is private to the user (0700), matching the
// socket dir and Claude Code's own ~/.claude/projects. chmod self-heals a dir
// created 0755 by an older binder.
export function stateDir(): string {
  const dir = process.env.BINDER_STATE_DIR || join(homedir(), '.local', 'state', 'bindertui');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Not ours to chmod (a shared BINDER_STATE_DIR); the mode above still applies to one we create.
  }
  return dir;
}

// Mode for files under the state dir: readable only by the user, since they
// hold prompts, responses, and tool output.
export const STATE_FILE_MODE = 0o600;

// The Claude Code config dir in effect.
export function configDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
}

// Codex's home: its login, config.toml and session files.
export function codexHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.CODEX_HOME || join(homedir(), '.codex');
}

export const expandHome = (p: string) => resolve(p.replace(/^~(?=$|\/)/, homedir()));

// configDirs as [folder, config dir] pairs, both expanded.
const folderRules = (config: BinderConfig): [string, string][] => Object.entries(config.configDirs ?? {}).map(([folder, dir]) => [expandHome(folder), expandHome(dir)]);

// An inherited CLAUDE_CONFIG_DIR that configDirs gives to a folder was set for
// that folder (by a shell hook there, when binder or the Mac app started from
// it), so it does not carry to sessions in other folders.
const setForAFolder = (env: NodeJS.ProcessEnv, rules: [string, string][]): boolean => !!env.CLAUDE_CONFIG_DIR && rules.some(([, dir]) => dir === expandHome(env.CLAUDE_CONFIG_DIR!));

// Every config dir binder may run claude with: the one for folders outside
// configDirs, then each configDirs one. Where to look for a session's transcript.
export function knownConfigDirs(env: NodeJS.ProcessEnv = process.env, config: BinderConfig = binderConfig()): string[] {
  const rules = folderRules(config);
  const outside = setForAFolder(env, rules) ? join(homedir(), '.claude') : configDir(env);
  return [...new Set([outside, ...rules.map(([, dir]) => dir)])];
}

// The environment for the claude child: the user's own, minus the NODE_ENV
// binder set for itself. The first configDirs folder holding cwd picks the
// config dir (the account), whatever binder inherited: one binder hosts
// sessions in many folders, so the CLAUDE_CONFIG_DIR of the shell that started
// it says nothing about this one. Outside every configDirs folder the
// inherited one stays, unless it was set for a configDirs folder.
export function childEnv(cwd: string, inherited: NodeJS.ProcessEnv = process.env, config: BinderConfig = binderConfig()): NodeJS.ProcessEnv {
  // Headless Claude Code keeps file checkpoints (for /rewind) only when asked.
  // It also leaves the Artifact tool off (live pages on claude.ai) unless
  // CLAUDE_CODE_ARTIFACT is set; config.json artifacts:false keeps it off.
  let env: NodeJS.ProcessEnv = {
    CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING: 'true',
    ...(config.artifacts !== false && { CLAUDE_CODE_ARTIFACT: '1' }),
    ...inherited,
  };
  if (env.BINDER_SET_NODE_ENV) {
    delete env.NODE_ENV;
    delete env.BINDER_SET_NODE_ENV;
  }
  const rules = folderRules(config);
  const rule = rules.find(([root]) => cwd === root || cwd.startsWith(root + '/'));
  // Claude Code's own default is reached by leaving CLAUDE_CONFIG_DIR unset:
  // set, even to ~/.claude, it reads another login (a keychain entry named
  // after the dir) and another .claude.json.
  if (rule && rule[1] !== join(homedir(), '.claude')) env.CLAUDE_CONFIG_DIR = rule[1];
  else if (rule || setForAFolder(env, rules)) delete env.CLAUDE_CONFIG_DIR;
  return env;
}
