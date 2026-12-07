import { createServer, type Server, type Socket } from 'node:net';
import { chmodSync, existsSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve, sep } from 'node:path';
import type { SessionHost } from '../host.js';
import { onLines } from '../lines.js';
import type { Block, Tab } from '../store.js';
import type { ImageAttachment } from '../claudeProcess.js';
import { addHistory, loadHistory } from '../history.js';
import { completeCommand, completePath } from '../complete.js';
import { sessionArtifacts } from '../artifacts.js';
import { diff, wireBlock, wireState, type Source } from './wire.js';
import { branches, sessionDiff } from '../gitDiff.js';
import { binderConfig } from '../config.js';
import { fileIndex, listDir, readText, writeText } from '../fileAccess.js';
import { liveElsewhere, lockPath, socketPath } from './sockets.js';

// Serves one session host on its unix socket (docs/remote-protocol.md). A
// connection starts with a hello: `info` answers one line and closes;
// `attach` gets a snapshot, then patches, and may send session requests.
// `roots` (set by the gateway) confines what that viewer may reach.

const PATCH_MS = 120;
// A 32 MB PDF is about 45 MB once base64.
const MAX_LINE = 64 * 1024 * 1024;

type Viewer = { socket: Socket; roots?: string[]; attached: boolean };
type Msg = Record<string, unknown> & { t?: string; id?: number };

export const within = (dir: string, root: string) => dir === root || dir.startsWith(root.endsWith(sep) ? root : root + sep);

function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

export function insideRoots(dir: string, roots: string[] | undefined): boolean {
  if (!roots) return true;
  const d = real(dir);
  return roots.some((r) => within(d, r));
}

function findBlock(blocks: Block[], id: string): Block | undefined {
  for (const b of blocks) {
    if (b.kind !== 'tool_use') continue;
    if (b.id === id) return b;
    const hit = findBlock(b.children, id);
    if (hit) return hit;
  }
  return undefined;
}

function rewindTargets(tabs: Tab[]) {
  const out: { uuid: string; prompt: string; tabId: number; seq: number }[] = [];
  for (const tab of tabs) {
    for (const turn of [...tab.earlier, tab]) {
      if (turn.uuid && turn.seq !== undefined && !turn.bash) out.push({ uuid: turn.uuid, prompt: turn.prompt, tabId: tab.id, seq: turn.seq });
    }
  }
  return out.sort((a, b) => b.seq - a.seq).map(({ seq: _seq, ...t }) => t);
}

const str = (v: unknown, name: string): string => {
  if (typeof v !== 'string') throw new Error(`${name} must be a string`);
  return v;
};

// Images, PDFs and text files (attachments.ts), each base64 with its name.
function images(v: unknown): ImageAttachment[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new Error('images must be a list');
  return v.map((i) => {
    const { mediaType, data, name } = (i ?? {}) as Record<string, unknown>;
    if (typeof mediaType !== 'string' || !/^(image\/(png|jpeg|gif|webp)|application\/pdf|text\/plain)$/.test(mediaType) || typeof data !== 'string') throw new Error('bad attachment');
    return { mediaType, data, ...(typeof name === 'string' && { name: name.slice(0, 200) }) };
  });
}

// What only a headless `binder host` can do: `restart` ends the process so a
// viewer can start the session again on binder's newer code. A host inside the
// terminal app passes nothing, and refuses. `close` ends the process after the
// `close` request has closed the session; both kinds of host pass it.
export type HostServerOptions = { restart?: () => void; close?: () => void };

export class HostServer {
  private server: Server | null = null;
  private listeningId: string | null = null;
  private viewers = new Set<Viewer>();
  private prev: Source | null = null;
  private timer: NodeJS.Timeout | null = null;
  private closed = false;
  // binder was rebuilt since this process started, so it runs the older code.
  private outdated = false;
  // Restarting: claude's exit is part of it, not news for the viewers.
  private quiet = false;

  constructor(
    private readonly host: SessionHost,
    private readonly opts: HostServerOptions = {},
  ) {
    host.on('change', this.schedule);
    host.on('cwd', this.schedule);
    host.on('effort', this.schedule);
    host.on('commands', (commands) => this.broadcast({ t: 'commands', commands }));
    host.on('session', () => {
      this.release();
      this.listen().catch(() => {});
      this.resync();
    });
  }

  private source(): Source {
    return { state: this.host.state, cwd: this.host.cwd, effort: this.host.effort, runningSince: this.host.runningSince, settledAt: this.host.settledAt, outdated: this.outdated };
  }

  /** binder's code on disk changed since this host started: viewers may restart it when idle. */
  markOutdated(): void {
    if (this.outdated) return;
    this.outdated = true;
    this.schedule();
  }

  /** Starts serving the host's current session. Throws if another live binder holds it. */
  async listen(): Promise<void> {
    if (this.closed) return;
    const id = this.host.sessionId;
    const other = liveElsewhere(id);
    if (other) throw new Error(`Session ${id} is open in another binder (pid ${other})`);
    const path = socketPath(id);
    if (existsSync(path)) unlinkSync(path); // left by a binder that crashed
    const server = createServer((socket) => this.accept(socket));
    await new Promise<void>((done, fail) => {
      server.once('error', fail);
      server.listen(path, () => {
        server.off('error', fail);
        done();
      });
    });
    chmodSync(path, 0o600);
    writeFileSync(lockPath(id), String(process.pid), { mode: 0o600 });
    if (this.host.sessionId !== id || this.closed) {
      // The host moved on (or closed) while this was starting.
      server.close();
      this.removeFiles(id);
      return;
    }
    this.server = server;
    this.listeningId = id;
  }

  private removeFiles(id: string): void {
    for (const p of [socketPath(id), lockPath(id)]) {
      try {
        unlinkSync(p);
      } catch {
        // already gone
      }
    }
  }

  private release(): void {
    const { server, listeningId } = this;
    this.server = null;
    this.listeningId = null;
    server?.close();
    if (listeningId) this.removeFiles(listeningId);
  }

  get viewerCount(): number {
    return [...this.viewers].filter((v) => v.attached).length;
  }

  close(): void {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.broadcast({ t: 'ended' });
    for (const v of this.viewers) v.socket.end();
    this.viewers.clear();
    this.release();
  }

  private write(v: Viewer, msg: unknown): void {
    if (!v.socket.destroyed) v.socket.write(JSON.stringify(msg) + '\n');
  }

  private broadcast(msg: unknown): void {
    const line = JSON.stringify(msg) + '\n';
    for (const v of this.viewers) if (v.attached && !v.socket.destroyed) v.socket.write(line);
  }

  private schedule = (): void => {
    if (this.timer || this.quiet || !this.viewerCount) return;
    this.timer = setTimeout(this.tick, PATCH_MS);
  };

  private tick = (): void => {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const next = this.source();
    const patch = this.prev ? diff(this.prev, next) : null;
    this.prev = next;
    if (patch) this.broadcast(patch);
  };

  private snapshot(): unknown {
    return { t: 'snapshot', state: wireState(this.source()), commands: this.host.commands, effort: this.host.effort ?? null };
  }

  // After a session switch every viewer starts over from a snapshot.
  private resync(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.prev = this.source();
    if (this.viewerCount) this.broadcast(this.snapshot());
  }

  private accept(socket: Socket): void {
    const viewer: Viewer = { socket, attached: false };
    this.viewers.add(viewer);
    socket.on('error', () => {});
    socket.on('close', () => this.viewers.delete(viewer));
    let first = true;
    onLines(socket, (line) => {
      if (line.length > MAX_LINE) return viewer.attached ? this.tooBig(viewer, line) : socket.destroy();
      let msg: Msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return socket.destroy();
      }
      // JSON.parse("null"/"5"/"true") is valid but not a request; reading .t or
      // .id off it would throw and take the process down.
      if (!msg || typeof msg !== 'object') return socket.destroy();
      if (first) {
        first = false;
        this.hello(viewer, msg);
      } else if (viewer.attached) {
        void this.handle(viewer, msg);
      }
    });
  }

  // A request over the line cap is refused, not taken in, and the viewer stays
  // attached: the reply goes to its id when that is at either end of the line
  // (the apps put it last, after the attachments), else a notice says why.
  private tooBig(v: Viewer, line: string): void {
    const error = `Too big to send: ${(line.length / 1024 / 1024).toFixed(1)} MB, over the ${MAX_LINE / 1024 / 1024} MB limit`;
    const at = (s: string) => /[{,]"id":(\d+)[,}]/.exec(s)?.[1];
    const id = at(line.slice(0, 1024)) ?? at(line.slice(-1024));
    this.write(v, id === undefined ? { t: 'notice', text: error } : { t: 'reply', id: Number(id), ok: false, error });
  }

  private hello(v: Viewer, msg: Msg): void {
    if (msg.t !== 'hello') return void v.socket.destroy();
    const s = this.host.state;
    if (msg.want === 'info') {
      this.write(v, {
        t: 'info',
        sessionId: this.host.sessionId,
        cwd: this.host.session.cwd,
        title: this.host.title,
        running: this.host.busy,
        model: s.model ?? null,
        pid: process.pid,
      });
      return void v.socket.end();
    }
    if (msg.want !== 'attach') return void v.socket.destroy();
    if (Array.isArray(msg.roots)) v.roots = msg.roots.filter((r): r is string => typeof r === 'string');
    if (!insideRoots(this.host.session.cwd, v.roots)) {
      this.write(v, { t: 'error', error: 'This session is outside the allowed folders' });
      return void v.socket.end();
    }
    // Existing viewers catch up first, so the snapshot and later patches line up.
    if (this.prev && this.viewerCount) this.tick();
    else this.prev = this.source();
    v.attached = true;
    this.write(v, this.snapshot());
  }

  private async handle(v: Viewer, msg: Msg): Promise<void> {
    const id = typeof msg.id === 'number' ? msg.id : undefined;
    try {
      const result = (await this.run(v, msg)) ?? {};
      if (id !== undefined) this.write(v, { t: 'reply', id, ok: true, result });
    } catch (e) {
      if (id !== undefined) this.write(v, { t: 'reply', id, ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  }

  private async run(v: Viewer, m: Msg): Promise<Record<string, unknown> | void> {
    const host = this.host;
    switch (m.t) {
      case 'send': {
        const text = str(m.text, 'text');
        if (!text.trim()) throw new Error('Nothing to send');
        addHistory(host.session.cwd, text);
        return { tabId: host.send(text, images(m.images), typeof m.tabId === 'number' ? m.tabId : undefined) };
      }
      case 'edit_queued': {
        const text = str(m.text, 'text');
        host.editQueued(Number(m.tabId), str(m.prompt, 'prompt'), text);
        if (text.trim()) addHistory(host.session.cwd, text);
        return;
      }
      case 'interrupt':
        return host.interrupt();
      case 'stop_bash':
        return host.stopBash(Number(m.tabId));
      case 'stop_task':
        return void (await host.stopTask(str(m.taskId, 'taskId')));
      case 'task_output':
        return await host.taskOutput(str(m.taskId, 'taskId'));
      case 'background':
        return void (await host.background());
      case 'answer':
        return host.answer(str(m.requestId, 'requestId'), (m.answers ?? {}) as Record<string, string>);
      case 'allow':
        return host.allow(str(m.requestId, 'requestId'));
      case 'deny':
        return host.deny(str(m.requestId, 'requestId'));
      case 'rewind_targets':
        return { targets: rewindTargets(host.state.tabs) };
      case 'rewind': {
        const mode = m.mode === 'code' || m.mode === 'conversation' ? m.mode : 'both';
        return await host.rewind(str(m.uuid, 'uuid'), mode);
      }
      case 'clear':
        return { message: host.clear(), sessionId: host.sessionId };
      case 'fork':
        return { message: host.fork(typeof m.title === 'string' ? m.title : ''), sessionId: host.sessionId };
      case 'rename':
        return void (await host.rename(str(m.title, 'title')));
      case 'resume': {
        const found = host.findSession(str(m.id, 'id'));
        if (!found) throw new Error(`No session ${String(m.id)}`);
        if (v.roots && !(found.cwd && insideRoots(found.cwd, v.roots))) throw new Error('That session is outside the allowed folders');
        return { message: host.resume(found), sessionId: host.sessionId };
      }
      case 'cd': {
        const path = str(m.path, 'path');
        const target = resolve(host.cwd, path.replace(/^~(?=$|\/)/, homedir()));
        if (!insideRoots(target, v.roots)) return { status: 'rejected', message: `${target} is outside the allowed folders` };
        return await host.changeDir(path, typeof m.trust === 'string' ? m.trust : undefined);
      }
      case 'models': {
        const r = await host.session.request('list_models');
        return { models: r.models ?? [] };
      }
      case 'set_model':
        return void (await host.setModel(str(m.model, 'model')));
      case 'set_effort':
        return void (await host.setEffort(str(m.level, 'level')));
      case 'set_permission_mode':
        return void (await host.setPermissionMode(str(m.mode, 'mode')));
      case 'cycle_mode':
        return { message: await host.cycleMode() };
      case 'set_fast_mode':
        return { message: await host.setFastMode(typeof m.on === 'boolean' ? m.on : undefined) };
      case 'mcp_status': {
        const r = await host.session.request('mcp_status');
        return { servers: r.mcpServers ?? [] };
      }
      case 'mcp_toggle':
        return void (await host.session.request('mcp_toggle', { serverName: str(m.server, 'server'), enabled: Boolean(m.enabled) }));
      case 'mcp_reconnect':
        return void (await host.session.request('mcp_reconnect', { serverName: str(m.server, 'server') }, 60000));
      case 'mcp_authenticate': {
        const r = await host.session.request('mcp_authenticate', { serverName: str(m.server, 'server') }, 60000);
        return { authUrl: typeof r.authUrl === 'string' ? r.authUrl : null };
      }
      case 'mcp_clear_auth':
        return void (await host.session.request('mcp_clear_auth', { serverName: str(m.server, 'server') }));
      case 'chrome_status':
        return { status: await host.session.request('get_chrome_dialog') };
      case 'rewind_preview': {
        const r = await host.session.request('rewind_files', { user_message_id: str(m.uuid, 'uuid'), dry_run: true });
        return { canRewind: r.canRewind !== false, files: Array.isArray(r.filesChanged) ? r.filesChanged.length : 0, error: typeof r.error === 'string' ? r.error : null };
      }
      case 'chrome':
        return { message: host.setChrome(Boolean(m.on)) };
      case 'artifacts':
        return { artifacts: sessionArtifacts(host.state.tabs) };
      case 'context_usage': {
        // What the context holds by category, as /context counts it; 'summary'
        // answers from the last response's usage, without token-count calls.
        const r = await host.session.request('get_context_usage', { detail: 'summary' });
        const num = (v: unknown) => (typeof v === 'number' ? v : 0);
        const categories = (Array.isArray(r.categories) ? (r.categories as Record<string, unknown>[]) : [])
          .filter((c) => typeof c.name === 'string' && typeof c.tokens === 'number')
          .map((c) => ({ name: c.name as string, tokens: c.tokens as number, kind: typeof c.kind === 'string' ? c.kind : 'used' }));
        return { categories, totalTokens: num(r.totalTokens), maxTokens: num(r.maxTokens), percentage: num(r.percentage) };
      }
      case 'history':
        return { prompts: loadHistory(host.session.cwd, 200) };
      case 'complete': {
        const partial = str(m.partial, 'partial');
        if (m.command) return { items: completeCommand(partial, 50) };
        // Path completion would otherwise list any directory (an absolute, `~`,
        // or `..` partial escapes the session folder), so confine it to roots.
        if (v.roots) {
          const slash = partial.lastIndexOf('/');
          const base = (slash >= 0 ? partial.slice(0, slash + 1) : '').replace(/^~(?=$|\/)/, homedir());
          if (!insideRoots(resolve(host.cwd, base), v.roots)) return { items: [] };
        }
        return { items: completePath(partial, host.cwd, 50) };
      }
      case 'plugins':
        return await host.plugins(m.available === true);
      case 'plugin_action':
        return { message: await host.pluginAction(str(m.action, 'action'), str(m.plugin, 'plugin'), typeof m.scope === 'string' ? m.scope : undefined) };
      case 'side_question': {
        const history = Array.isArray(m.history) ? (m.history as Array<Record<string, unknown>>).filter((h) => typeof h?.question === 'string' && typeof h?.response === 'string').map((h) => ({ question: h.question as string, response: h.response as string })) : [];
        return await host.sideQuestion(str(m.question, 'question'), history);
      }
      // The Mac app's file pane: the session folder's files.
      case 'file_list':
        return await listDir(host.cwd, typeof m.dir === 'string' ? m.dir : '');
      case 'file_index':
        return await fileIndex(host.cwd);
      case 'file_read':
        return await readText(host.cwd, str(m.path, 'path'));
      case 'file_write':
        // config.json's fileEditing: false makes the file pane read-only for every viewer.
        if (binderConfig().fileEditing === false) throw new Error('File editing is off (fileEditing in config.json)');
        if (typeof m.text !== 'string') throw new Error('Missing text');
        return await writeText(host.cwd, str(m.path, 'path'), m.text, typeof m.mtime === 'number' ? m.mtime : undefined, m.force === true);
      case 'pr':
        await host.refreshPr();
        return { pr: host.state.pr ?? null };
      case 'pr_fix':
        return { message: host.fixPr() };
      case 'pr_merge':
        return { message: await host.mergePr() };
      case 'diff':
        // The session's changes against `base`: HEAD unless it or config.json's diffBase says.
        return { ...(await sessionDiff(host.cwd, typeof m.base === 'string' && m.base ? m.base : (binderConfig().diffBase ?? 'HEAD'))) };
      case 'branches':
        return { branches: await branches(host.cwd) };
      case 'image': {
        // A tool result's image (toolUseId) or one sent with a prompt (turn: its
        // place among the tab's turns, oldest first).
        const tab = host.state.tabs.find((t) => t.id === m.tabId);
        const turns = tab ? [...tab.earlier, tab] : [];
        const index = Number(m.index ?? 0);
        const call = typeof m.toolUseId === 'string' ? turns.map((turn) => findBlock(turn.blocks, m.toolUseId as string)).find(Boolean) : undefined;
        const images = call?.kind === 'tool_use' ? call.result?.images : turns[Number(m.turn)]?.images;
        const img = images?.[index];
        if (!img) throw new Error('No such image');
        return { mediaType: img.mediaType, data: img.data };
      }
      case 'tool_detail': {
        const tab = host.state.tabs.find((t) => t.id === m.tabId);
        const toolId = str(m.toolUseId, 'toolUseId');
        const block = tab && [...tab.earlier, tab].map((turn) => findBlock(turn.blocks, toolId)).find(Boolean);
        if (!block) throw new Error('No such tool call');
        return { block: wireBlock(block, true) };
      }
      case 'restart':
        return host.restart();
      case 'restart_host': {
        const restart = this.opts.restart;
        if (!restart) throw new Error('This session runs in the terminal app; restart binder there');
        const s = host.state;
        const working = host.busy || s.question || s.backgroundTasks.length > 0 || s.tabs.some((t) => t.bash && t.status === 'running');
        if (working) throw new Error('Wait until the session is idle');
        this.quiet = true;
        // After this reply is written.
        setImmediate(restart);
        return;
      }
      case 'close': {
        const close = this.opts.close;
        if (!close) throw new Error('This host cannot be closed from here');
        host.markClosed(m.force === true);
        this.quiet = true;
        // After this reply is written.
        setImmediate(close);
        return;
      }
      default:
        throw new Error(`Unknown request: ${String(m.t)}`);
    }
  }
}
