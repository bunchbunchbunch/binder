import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ImageAttachment } from '@shared/api';
import { localCommand, visibleCommands, type LocalCommandName } from '../lib/commands';
import { elapsed, fmtTokens, plural, shortPath } from '../lib/format';
import { turnVerb } from '../lib/work';
import { closeConn, errText, getState, moveToWindow, openSession, reopen, request, restartHost, sessionFacts, setActiveTab, setState, toast, useApp, type Conn } from '../store';
import { windowSession } from '../lib/window';
import { openPreview } from '../lib/preview';
import { DEFAULT_STATUS, renderTemplate, sessionFields } from '../lib/sidebarText';
import type { BackgroundTask, WireBlock } from '@shared/wire';
import { ConfirmPanel } from './Picker';
import { ArtifactsPanel, CdPanel, FilesPanel, FindingsPanel, PluginsPanel, PrPanel, SchedulePanel, whenText, ContextPanel, ChromePanel, cycleEffort, cycleModel, EffortPanel, McpPanel, ModelPanel, openLatestArtifact, PermissionModePanel, RewindPanel, TasksPanel, taskMeta } from '../panels/SessionPanels';
import { Composer, type ComposerHandle } from './Composer';
import { QuestionCard } from './QuestionCard';
import { HelpView } from './Shortcuts';
import { PERMISSION_MODES, StatusBar } from './StatusBar';
import { Pinned } from './Pinned';
import { DiffPane } from '../panels/DiffPane';
import { FilePane } from '../panels/FilePane';
import { askSide, SideChat, type SideItem } from './SideChat';
import { tabsFindings } from '../lib/findings';
import { TermView } from './TermView';
import { TabBar } from './TabBar';
import { PromptText, Transcript, type PendingPrompt } from './Transcript';
import { Welcome } from './Welcome';

// One session: its tabs, the active tab's transcript, the status row, the
// prompt (or a question in its place), and binder's panels. While it is the
// session on screen it takes the TUI's keys.

type Panel =
  | { kind: 'model' | 'effort' | 'mode' | 'cd' | 'mcp' | 'chrome' | 'rewind' | 'artifacts' | 'files' | 'pr' | 'findings' | 'context' }
  // `base`: the branch /diff named.
  | { kind: 'diff'; base?: string }
  | { kind: 'filepane'; path?: string; quick?: boolean }
  | { kind: 'schedule' }
  | { kind: 'plugins' }
  // `taskId`: the task to show first.
  | { kind: 'tasks'; taskId?: string }
  | { kind: 'confirm'; title: string; question: string; yes: string; onYes: () => void };

// A command or agent the running turn waits on, which Ctrl+B moves to the background.
function waitsOnForeground(blocks: WireBlock[]): boolean {
  return blocks.some((b) => b.kind === 'tool_use' && b.final && !b.result && ['Bash', 'Agent', 'Task'].includes(b.name) && !(b.input as { run_in_background?: unknown }).run_in_background);
}

const DOUBLE_ESC_MS = 600;
// Attachments one prompt can carry, base64-encoded (the host's line cap is 64 MiB).
const MAX_ATTACHED = 60 * 1024 * 1024;

const isEditable = (t: EventTarget | null) => t instanceof HTMLElement && (t.isContentEditable || t.tagName === 'INPUT' || t.tagName === 'TEXTAREA');

type Props = {
  conn: Conn;
  // On screen with the keyboard; `onScreen` is on screen at all (the other half of split view has no keyboard).
  visible: boolean;
  onScreen: boolean;
  // Its half in split view.
  side?: 'left' | 'right';
  // A window-wide panel (session switcher, new session) has the keys.
  appPanelOpen: boolean;
  onSwitcher: (scope: 'folder' | 'all') => void;
  onSettings: () => void;
};

export function SessionView({ conn: c, visible, onScreen, side, appPanelOpen, onSwitcher, onSettings }: Props) {
  const s = c.state;
  const detail = useApp((st) => st.detail);
  const sticky = useApp((st) => st.stickyPrompt);
  const statusText = useApp((st) => st.statusText);
  const restartOnUpdate = useApp((st) => st.restartOnUpdate);
  const todoPanel = useApp((st) => st.todoPanel);
  const findingsCard = useApp((st) => st.findingsCard);
  // /btw's side chat, while open.
  const [sideItems, setSideItems] = useState<SideItem[] | null>(null);
  // A turn that ends may have changed the app: its preview reloads (config.json previewReload).
  const runningNow = s?.running ?? null;
  const wasRunning = useRef(runningNow);
  useEffect(() => {
    const st = getState();
    if (wasRunning.current !== null && runningNow === null && st.previewReload && st.previews[c.id]?.url) window.binder.previewReload(c.id);
    wasRunning.current = runningNow;
  }, [runningNow]);
  const sideNow = useRef(sideItems);
  sideNow.current = sideItems;
  const ask = (question: string) => setSideItems(askSide(c.id, sideNow.current ?? [], question, setSideItems));
  // Ctrl+T, as in Claude Code: every todo, and the plan.
  const [pinnedOpen, setPinnedOpen] = useState(false);
  // ⌃`: the session's own terminal under the prompt. It starts the first time and keeps running while hidden.
  const [term, setTerm] = useState<'off' | 'shown' | 'hidden'>('off');
  const toggleTerm = () => setTerm((t) => (t === 'shown' ? 'hidden' : 'shown'));
  useEffect(() => () => window.binder.termStop(c.id), [c.id]);
  const [panel, setPanel] = useState<Panel | null>(null);
  const [help, setHelp] = useState(false);
  // The queued prompt (by tab and text) the composer is editing.
  const [editing, setEditing] = useState<{ tabId: number; prompt: string } | null>(null);
  // Ctrl+E per tab, until the turn's automatic state changes (as in the TUI).
  const [overrides, setOverrides] = useState<Record<number, { value: boolean; auto: boolean }>>({});
  const composer = useRef<ComposerHandle>(null);
  // Text in the prompt (the composer says when that changes).
  const [typing, setTyping] = useState(Boolean(c.draft));
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const lastTop = useRef(0);
  const lastEsc = useRef(0);

  // The active tab; while a just-sent prompt's tab has not arrived yet (it
  // comes with the host's next patch), the one shown before stays.
  const shown = useRef<number | null>(null);
  const tab = s?.tabs.find((t) => t.id === c.activeTab) ?? s?.tabs.find((t) => t.id === shown.current) ?? s?.tabs.at(-1) ?? null;
  // The latest code review's findings (/findings, the diff pane): the active tab's, else the newest tab's.
  const review = useMemo(() => (s ? tabsFindings(s.tabs, Math.max(0, s.tabs.findIndex((t) => t.id === tab?.id))) : null), [s?.tabs, tab?.id]);
  shown.current = tab?.id ?? null;
  const questionPending = Boolean(s?.question && s.running === tab?.id);
  const auto = tab?.status === 'running' && !questionPending;
  const o = tab ? overrides[tab.id] : undefined;
  const expanded = o && o.auto === auto ? o.value : auto;
  const expandEarlier = Boolean(o && o.auto === auto && o.value);
  const busy = Boolean(s && (s.running !== null || s.queue.length > 0 || s.steer));

  // The status row's timer (from c.runningSince) and background tasks' timers.
  const runningId = s?.running ?? null;
  const ticking = runningId !== null || Boolean(s?.backgroundTasks?.length);
  const [, tick] = useState(0);
  useEffect(() => {
    if (!ticking) return;
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [ticking]);

  // Follow the bottom while output streams, until the user scrolls up.
  const toBottom = () => {
    const el = scroller.current;
    if (el && follow.current) el.scrollTop = el.scrollHeight;
  };
  useLayoutEffect(toBottom);

  // The sticky prompt (config.json stickyPrompt), as in the TUI: the tab's
  // latest prompt, held under the tabs in place of the transcript's. Its
  // first 3 lines; Home or a click shows it whole, until the next scroll.
  // The latest prompt sent, so not a turn about background work (as in the TUI).
  const pinned = sticky && tab && !help ? ([...tab.earlier, tab].reverse().find((t) => !t.auto) ?? null) : null;
  const [full, setFull] = useState(false);
  const [cut, setCut] = useState(0);
  const pinnedText = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const p = pinnedText.current;
    if (!p) return;
    // Lines the three cut off.
    const measure = () => setCut(full ? 0 : Math.round((p.scrollHeight - p.clientHeight) / parseFloat(getComputedStyle(p).lineHeight)));
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(p);
    return () => ro.disconnect();
  }, [pinned?.prompt, full]);

  useEffect(() => {
    if (!content.current) return;
    const ro = new ResizeObserver(toBottom);
    ro.observe(content.current);
    return () => ro.disconnect();
  }, []);
  useEffect(() => {
    follow.current = true;
    setFull(false);
    toBottom();
  }, [c.activeTab, tab?.status === 'running']);

  const pending = useMemo(() => {
    const list: PendingPrompt[] = [];
    if (!s || !tab) return list;
    if (s.steer && s.steer.tabId === tab.id) list.push({ prompt: s.steer.prompt, sending: true });
    for (const q of s.queue) if (q.followup && q.tabId === tab.id) list.push({ prompt: q.prompt, sending: false, auto: q.auto });
    return list;
  }, [s?.steer, s?.queue, tab?.id]);

  const toggleWork = () => {
    if (!tab) return;
    setOverrides((cur) => ({ ...cur, [tab.id]: { value: !expanded, auto } }));
    if (!expanded) {
      // Expanding brings the start of the work into view.
      follow.current = false;
      requestAnimationFrame(() => scroller.current?.querySelector('[data-work]')?.scrollIntoView({ block: 'start' }));
    } else follow.current = true;
  };

  const changeDir = (arg: string, trust?: string) => {
    if (!arg) return toast(`Working directory: ${s?.cwd}`);
    request(c.id, 'cd', { path: arg, ...(trust && { trust }) })
      .then((r) => {
        if (r.status === 'ok') toast(`Now in ${shortPath(String(r.cwd))}`);
        else if (r.status === 'rejected') toast(String(r.message), true);
        else
          setPanel({
            kind: 'confirm',
            title: 'Trust this folder?',
            question: `Claude Code will be able to read, edit and run things in ${r.directory}`,
            yes: 'Yes, trust it',
            onYes: () => changeDir(arg, String(r.directory)),
          });
      })
      .catch((e) => toast(`cd failed: ${errText(e)}`, true));
  };

  const run = (t: string, fields?: Record<string, unknown>) =>
    request(c.id, t, fields)
      .then((r) => {
        if (typeof r.message === 'string') toast(r.message);
      })
      .catch((e) => toast(errText(e), true));

  const runLocal = (name: LocalCommandName, args: string) => {
    switch (name) {
      case 'help':
        return setHelp(true);
      case 'exit':
        return closeConn(c.id);
      case 'settings':
        return onSettings();
      case 'files':
        return tab ? setPanel({ kind: 'files' }) : toast('No tab yet');
      case 'diff':
        return setPanel({ kind: 'diff', base: args || undefined });
      case 'pr':
        return setPanel({ kind: 'pr' });
      case 'findings':
        return setPanel({ kind: 'findings' });
      case 'open':
        return setPanel(args ? { kind: 'filepane', path: args } : { kind: 'filepane', quick: true });
      case 'plugins':
        // A Codex session's host leaves /plugins and /tasks out of its commands: refused, in the TUI's words.
        if (!c.commands.some((x) => x.name === name)) return toast(`/${name} is not available in a Codex session`, true);
        return setPanel({ kind: 'plugins' });
      case 'preview':
        return void openPreview(c, args);
      case 'simulator':
        if (windowSession) return toast('The simulator shows in the main window: /simulator there opens it');
        return setState((st) => ({ simulator: !st.simulator }));
      case 'schedule': {
        if (!args) return setPanel({ kind: 'schedule' });
        if (c.computer) return toast('Scheduled tasks run on this Mac: add one from a session here', true);
        const words = args.trim().split(/\s+/);
        // binder reads the when; the rest is the prompt (bindertui's splitWhen).
        return void window.binder
          .schedule(['add', '--cwd', s?.cwd ?? c.cwd, '--', ...words])
          .then((r) => {
            const t = r as { name: string; when: string };
            void window.binder.schedule(['list']).then((list) => {
              const row = (list as Array<{ name: string; describe: string; next: number | null }>).find((x) => x.name === t.name);
              toast(`Scheduled "${t.name}": ${row?.describe ?? t.when}${row?.next ? `, next ${whenText(row.next)}` : ''}${getState().schedules ? '' : ' (scheduled tasks are off in config.json)'}`);
            });
          })
          .catch((e) => toast(errText(e), true));
      }
      case 'btw':
        // Off: Claude Code gets it as typed.
        if (!getState().sideChat) return void request(c.id, 'send', { text: `/btw ${args}`.trim() }).catch((e) => toast(errText(e), true));
        if (!args) return setSideItems((items) => items ?? []);
        return ask(args);
      case 'window':
        if (windowSession) return toast('This session has its own window already');
        return getState().splitView ? moveToWindow(c.id) : toast('Session windows are off (config.json splitView)');
      case 'tasks':
        if (!c.commands.some((x) => x.name === name)) return toast(`/${name} is not available in a Codex session`, true);
        return setPanel({ kind: name });
      case 'artifacts':
      case 'mcp':
      case 'chrome':
        return setPanel({ kind: name });
      case 'model':
      case 'effort': {
        if (!args) return setPanel({ kind: name });
        const [t, field, label] = name === 'model' ? ['set_model', 'model', 'Model'] : ['set_effort', 'level', 'Effort'];
        request(c.id, t, { [field]: args })
          .then(() => toast(`${label}: ${args}`))
          .catch((e) => toast(`/${name}: ${errText(e)}`, true));
        return;
      }
      case 'rename':
        return void request(c.id, 'rename', { title: args }).catch((e) => toast(`/rename: ${errText(e)}`, true));
      case 'permission-mode':
        if (!args) return setPanel({ kind: 'mode' });
        return void request(c.id, 'set_permission_mode', { mode: args === 'manual' ? 'default' : args })
          .then(() => toast(`Permission mode: ${PERMISSION_MODES[args === 'manual' ? 'default' : args]?.[0] ?? args}`))
          .catch((e) => toast(`/permission-mode: ${errText(e)}`, true));
      case 'fast':
        if (args && args !== 'on' && args !== 'off') return toast('/fast takes on or off', true);
        return void run('set_fast_mode', args ? { on: args === 'on' } : undefined);
      case 'resume': {
        if (!args) return onSwitcher('folder');
        const hit = getState().sessions.find((r) => r.id.startsWith(args));
        return hit ? openSession({ cwd: hit.cwd, sessionId: hit.id, resume: true, title: hit.title, computer: hit.computer }) : toast(`No session ${args}`, true);
      }
    }
    if (busy) return toast(`Wait for the running turn to finish (or press Esc) before /${name}`, true);
    switch (name) {
      case 'clear':
        return void run('clear');
      case 'fork':
        return void run('fork', { title: args });
      case 'rewind':
        return setPanel({ kind: 'rewind' });
      case 'cd':
        return changeDir(args);
    }
  };

  // Up on an empty prompt, or a queued prompt's Edit, opens it in the
  // composer. Enter saves it in place (empty removes it); Esc leaves it as it was.
  const lastQueued = s?.queue.filter((q) => q.tabId === tab?.id && !q.auto).at(-1);
  const editQueued = (tabId: number, prompt: string) => {
    if (composer.current?.hasText()) return toast('Send or clear the prompt first', true);
    setEditing({ tabId, prompt });
    composer.current?.setText(prompt);
  };
  const cancelEdit = () => {
    setEditing(null);
    composer.current?.setText('');
  };
  const saveEdit = (text: string) => {
    const { tabId, prompt } = editing!;
    setEditing(null);
    request(c.id, 'edit_queued', { tabId, prompt, text })
      .then(() => {
        if (!text.trim()) toast('Removed the queued prompt');
      })
      .catch((e) => {
        // It left the queue (sent, or removed elsewhere) first: the edit stays in the prompt.
        composer.current?.setText(text);
        toast(errText(e), true);
      });
  };
  const removeQueued = (tabId: number, prompt: string) => void request(c.id, 'edit_queued', { tabId, prompt, text: '' }).catch((e) => toast(errText(e), true));

  // False: refused, so the composer keeps the prompt; a promise of false: the send failed, and it gets it back.
  const send = (text: string, images: ImageAttachment[], followup: boolean): false | Promise<boolean> | void => {
    setHelp(false);
    if (editing) return saveEdit(text);
    const local = /^!\s*\S/.test(text) ? null : localCommand(text);
    if (local) return runLocal(local.name, local.args);
    // Too big for the host's line: refused before anything goes.
    const encoded = images.reduce((n, a) => n + a.data.length, 0);
    if (encoded > MAX_ATTACHED) return toast(`The attachments come to ${Math.round(encoded / 1024 / 1024)} MB encoded, over the 60 MB one prompt can carry`, true), false;
    // Ctrl+Enter keeps the prompt in the current tab: on a running turn it is
    // sent at once (Claude Code's "send now"), otherwise it waits its turn.
    const into = followup && tab && !tab.bash ? tab.id : undefined;
    return request(c.id, 'send', { text, ...(images.length && { images }), ...(into !== undefined && { tabId: into }) }).then(
      (r) => {
        if (typeof r.tabId === 'number') setActiveTab(c.id, r.tabId);
        follow.current = true;
        return true;
      },
      (e) => {
        toast(errText(e), true);
        return false;
      },
    );
  };

  const moveTab = (delta: number) => {
    if (!s?.tabs.length) return;
    const n = s.tabs.length;
    const i = Math.max(0, s.tabs.findIndex((t) => t.id === c.activeTab));
    setActiveTab(c.id, s.tabs[(((i + delta) % n) + n) % n].id);
  };

  const keys = useRef<(e: KeyboardEvent) => void>(() => {});
  keys.current = (e: KeyboardEvent) => {
    if (e.defaultPrevented || appPanelOpen) return;
    const ctrl = e.ctrlKey && !e.metaKey && !e.altKey;
    const take = () => e.preventDefault();
    if (ctrl && e.key === ']') return take(), void openLatestArtifact(c.id);
    if (panel) return;
    if (help && e.key === 'Escape') return take(), setHelp(false);
    // ⌘P: find a file in the session folder, to read or edit.
    if (e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && e.key === 'p') return take(), setPanel({ kind: 'filepane', quick: true });
    if (ctrl && e.key === 'r') {
      take();
      if (c.status === 'detached' || c.status === 'failed') reopen(c.id);
      else if (s?.childExit) void run('restart');
      return;
    }
    if (!s || c.status !== 'attached') return;
    if (e.key === 'Escape' && !s.question) {
      take();
      if (editing) return cancelEdit();
      if (tab?.bash && tab.status === 'running') return void run('stop_bash', { tabId: tab.id });
      if (s.running !== null) return void run('interrupt');
      // Esc twice while idle: rewind, as in Claude Code.
      const now = Date.now();
      if (now - lastEsc.current < DOUBLE_ESC_MS) {
        lastEsc.current = 0;
        runLocal('rewind', '');
      } else lastEsc.current = now;
      return;
    }
    if (ctrl && e.key === 'o') return take(), setState((st) => ({ detail: !st.detail }));
    // As in Claude Code: the running turn's commands and agents carry on in the background.
    if (ctrl && e.key === 'b' && s.running !== null) {
      take();
      const moved = waitsOnForeground(s.tabs.find((t) => t.id === s.running)?.blocks ?? []);
      return void request(c.id, 'background').then(
        () => toast(moved ? 'Running in the background' : 'Nothing to move to the background'),
        (err) => toast(errText(err), true),
      );
    }
    if (ctrl && e.key === 'e') return take(), toggleWork();
    if (ctrl && e.key === 't') return take(), setPinnedOpen((o) => !o);
    if (ctrl && e.code === 'Backquote') return take(), toggleTerm();
    if (ctrl && (e.key === 'n' || e.key === 'ArrowRight')) return take(), moveTab(1);
    if (ctrl && e.key === 'ArrowLeft') return take(), moveTab(-1);
    // pi's keys: Ctrl+L picks a model, Ctrl+P / Shift+Ctrl+P cycle models, Shift+Tab cycles the effort level.
    if (ctrl && e.key === 'l') return take(), runLocal('model', '');
    if (ctrl && e.key.toLowerCase() === 'p') return take(), void cycleModel(c.id, e.shiftKey ? -1 : 1).then(toast, (err) => toast(errText(err), true));
    if (e.key === 'Tab' && e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) return take(), void cycleEffort(c.id).then(toast, (err) => toast(errText(err), true));
    // Claude Code's keys for these: ⌥M steps the permission mode (its Shift+Tab, taken by effort here), ⌥O fast mode.
    const alt = e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey;
    if (alt && e.code === 'KeyM') return take(), void run('cycle_mode');
    if (alt && e.code === 'KeyO') return take(), void run('set_fast_mode');
    if (e.altKey && !e.metaKey && !e.ctrlKey && /^Digit[1-9]$/.test(e.code)) {
      take();
      const t = s.tabs[Number(e.code.slice(5)) - 1];
      if (t) setActiveTab(c.id, t.id);
      return;
    }
    const el = scroller.current;
    if (el && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && ['PageUp', 'PageDown', 'Home', 'End'].includes(e.key)) {
      take();
      const page = Math.max(40, el.clientHeight - 60);
      setFull(e.key === 'Home');
      if (e.key === 'PageUp') el.scrollBy({ top: -page });
      else if (e.key === 'PageDown') el.scrollBy({ top: page });
      else if (e.key === 'Home') {
        follow.current = false;
        el.scrollTop = 0;
      } else {
        follow.current = true;
        toBottom();
      }
      return;
    }
    // Typing while the transcript has focus goes to the prompt.
    if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !isEditable(e.target) && !s.question) composer.current?.focus();
  };
  useEffect(() => {
    if (!visible) return;
    const h = (e: KeyboardEvent) => keys.current(e);
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [visible]);

  // binder was rebuilt since this session's host started, so new requests
  // (a new key, a new panel) would fail there: restart the host on the new
  // build once nothing would be cut short. Not while you are typing into it.
  const working = Boolean(s && (busy || s.question || s.backgroundTasks?.length || s.tabs.some((t) => t.bash && t.status === 'running')));
  useEffect(() => {
    if (!restartOnUpdate || !s?.outdated || c.status !== 'attached' || working || panel || editing) return;
    if (visible && typing) return;
    restartHost(c.id);
  }, [restartOnUpdate, s?.outdated, c.status, working, panel, editing, visible, typing]);

  const renderPanel = (p: Panel) => {
    const common = { conn: c.id, close: () => setPanel(null), active: visible && !appPanelOpen };
    switch (p.kind) {
      case 'model':
        return <ModelPanel {...common} current={s?.model ?? null} />;
      case 'effort':
        return <EffortPanel {...common} model={s?.model ?? null} current={s?.effort ?? null} />;
      case 'mode':
        return <PermissionModePanel {...common} current={s?.permissionMode ?? null} />;
      case 'cd':
        return <CdPanel {...common} cwd={s?.cwd ?? c.cwd} computer={c.computer} onPick={(dir) => changeDir(dir)} />;
      case 'mcp':
        return <McpPanel {...common} />;
      case 'chrome':
        return <ChromePanel {...common} />;
      case 'rewind':
        return <RewindPanel {...common} onRewound={(text) => text && composer.current?.setText(text)} />;
      case 'artifacts':
        return <ArtifactsPanel {...common} />;
      case 'pr':
        return <PrPanel {...common} pr={s?.pr ?? null} />;
      case 'findings':
        return <FindingsPanel {...common} review={review} />;
      case 'schedule':
        return <SchedulePanel {...common} />;
      case 'plugins':
        return <PluginsPanel {...common} />;
      case 'filepane':
        return <FilePane conn={c.id} close={() => setPanel(null)} path={p.path} quick={p.quick} running={s?.running !== null && s?.running !== undefined} local={!c.computer} cwd={s?.cwd ?? c.cwd} />;
      case 'diff':
        return <DiffPane conn={c.id} close={() => setPanel(null)} onSent={() => setPanel(null)} review={findingsCard ? review : null} initialBase={p.base} />;
      case 'files':
        return tab ? <FilesPanel {...common} tab={tab} cwd={s?.cwd ?? c.cwd} local={!c.computer} /> : null;
      case 'context':
        return <ContextPanel {...common} />;
      case 'tasks':
        return <TasksPanel {...common} tasks={s?.backgroundTasks ?? []} tabs={s?.tabs ?? []} cwd={s?.cwd ?? ''} initial={p.taskId} onGoTo={(id) => setActiveTab(c.id, id)} />;
      case 'confirm':
        return (
          <ConfirmPanel
            active={common.active}
            title={p.title}
            question={p.question}
            yes={p.yes}
            onAnswer={(ok) => {
              setPanel(null);
              if (ok) p.onYes();
            }}
          />
        );
    }
  };

  const runningTab = s?.tabs.find((t) => t.id === s.running);
  const answering = Boolean(s?.question);
  const verb = runningTab && s ? turnVerb(runningTab.blocks, s.activity, s.interrupting) : '';
  // The thinking count only while thinking, as in the TUI.
  const turnStatus =
    runningTab && s && !answering
      ? `${verb}… (${elapsed(Date.now() - (c.runningSince ?? Date.now()))}${verb === 'Thinking' && s.thinkingTokens ? ` · ${fmtTokens(s.thinkingTokens)} thinking tokens` : ''} · esc to interrupt${waitsOnForeground(runningTab.blocks) ? ' · ⌃B to run in background' : ''})${runningTab.id !== tab?.id ? ` · tab ${runningTab.id}` : ''}`
      : '';
  const commands = useMemo(() => visibleCommands(c.commands), [c.commands]);

  return (
    // A click in the other half of split view gives it the keyboard.
    <div className={`session${side ? ` split-${side}` : ''}${side && visible ? ' focused' : ''}`} hidden={!onScreen} onMouseDownCapture={() => !visible && setState({ active: c.id })}>
      {s?.title && (
        <div className="session-title" title={s.title}>
          {s.title}
        </div>
      )}
      <div className="titlebar">
        {s ? <TabBar tabs={s.tabs} active={tab?.id ?? null} onSelect={(id) => setActiveTab(c.id, id)} /> : <div className="no-tabs" />}
      </div>
      {pinned && (
        <div
          className={`sticky-prompt${full ? ' full' : ''}`}
          onClick={() => {
            // A drag that selected the prompt's text is not a click.
            if (window.getSelection()?.isCollapsed) setFull(!full);
          }}
          title={full ? 'Show the first lines' : 'Show the whole prompt'}
        >
          <div className="sticky-column">
            <div className={`prompt${pinned.bash ? ' bash' : ''}`}>
              <div ref={pinnedText} className="clamp">
                <PromptText text={pinned.prompt} />
              </div>
            </div>
            {cut > 0 && <div className="sticky-more">+{plural(cut, 'line')}</div>}
          </div>
        </div>
      )}
      {c.status === 'opening' && <div className="banner info">Starting the session…</div>}
      {c.status === 'failed' && (
        <div className="banner">
          <span className="err">Could not open the session.</span> {c.error}
          <div className="turn-note">
            <kbd>⌃R</kbd> tries again · <kbd>⌘W</kbd> closes it
          </div>
        </div>
      )}
      {c.status === 'detached' && (
        <div className="banner info">
          {c.error ?? 'The session ended'}. <kbd>⌃R</kbd> reopens it.
        </div>
      )}
      {s?.childExit && (
        <div className="banner">
          <span className="err">claude exited (code {String(s.childExit.code)}).</span> Press <kbd>⌃R</kbd> to restart and resume.
          {s.childExit.stderr.length > 0 && <pre>{s.childExit.stderr.slice(-5).join('\n')}</pre>}
        </div>
      )}
      <div
        className="scroller"
        ref={scroller}
        // Any move up stops following the output; reaching the bottom again resumes it.
        onWheel={(e) => {
          if (e.deltaY < 0) follow.current = false;
          setFull(false);
        }}
        onScroll={() => {
          const el = scroller.current!;
          const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 4;
          if (atBottom) follow.current = true;
          else if (el.scrollTop < lastTop.current) follow.current = false;
          lastTop.current = el.scrollTop;
        }}
      >
        <div ref={content}>
          {help ? (
            <HelpView commandCount={commands.length} />
          ) : s && tab ? (
            <Transcript tab={tab} ctx={{ conn: c.id, session: s.sessionId, tabId: tab.id, cwd: s.cwd, detail, local: !c.computer }} expanded={expanded} expandEarlier={expandEarlier} onToggle={toggleWork} pending={pending} pinned={pinned} queued={{ edit: (p) => editQueued(tab.id, p), remove: (p) => removeQueued(tab.id, p) }} />
          ) : s ? (
            <Welcome model={s.model} effort={s.effort} cwd={s.cwd} />
          ) : null}
        </div>
      </div>
      {s && (
        <div className="dock">
          <div className="activity">
            <span className="now">
              {turnStatus && <span className="spin">✻</span>} {turnStatus}
            </span>
            <span className="side">{s.queue.length ? `${s.queue.length} queued` : ''}</span>
          </div>
          {s.backgroundTasks?.length ? <BackgroundTasks tasks={s.backgroundTasks} onOpen={(taskId) => setPanel({ kind: 'tasks', taskId })} /> : null}
          {todoPanel && <Pinned conn={c.id} tabs={s.tabs} open={pinnedOpen} onToggle={() => setPinnedOpen(!pinnedOpen)} />}
          {sideItems && (
            <SideChat
              items={sideItems}
              onAsk={ask}
              onClose={() => {
                setSideItems(null);
                composer.current?.focus();
              }}
            />
          )}
          {s.question && (
            <QuestionCard
              key={s.question.requestId}
              question={s.question}
              active={visible && !panel && !appPanelOpen}
              onAnswer={(answers) => void run('answer', { requestId: s.question!.requestId, answers })}
              onDeny={() => void run('deny', { requestId: s.question!.requestId })}
            />
          )}
          {/* Hidden, not unmounted, under a question: the draft stays. */}
          <div hidden={answering}>
            <Composer
              ref={composer}
              conn={c.id}
              cwd={s.cwd}
              commands={commands}
              suggestion={s.suggestion}
              running={s.running !== null}
              active={visible && !answering && !panel && !appPanelOpen && c.status === 'attached'}
              draft={c.draft}
              onEditQueued={lastQueued && !editing ? () => editQueued(lastQueued.tabId, lastQueued.prompt) : undefined}
              editing={editing !== null}
              onTyping={setTyping}
              onSubmit={send}
            />
          </div>
          <StatusBar
            s={s}
            text={renderTemplate(statusText ?? DEFAULT_STATUS, sessionFields(sessionFacts(c), Date.now()))}
            onPick={(kind) => {
              if (c.status !== 'attached') return;
              if (kind === 'cd' && busy) return toast('Wait for the running turn to finish (or press Esc) before /cd', true);
              setPanel({ kind });
            }}
            onFast={() => void run('set_fast_mode', { on: false })}
          />
          {visible && <Toast />}
        </div>
      )}
      {term !== 'off' && s && (
        <div className="session-term" hidden={term === 'hidden'}>
          <div className="session-term-head">
            <span>Terminal · {shortPath(s.cwd)}</span>
            <button title="Hide it (⌃`)" onClick={() => setTerm('hidden')}>
              ×
            </button>
          </div>
          <TermView
            name={`term:${c.id}`}
            label="The shell"
            className="session-term-body"
            focus={visible && term === 'shown'}
            start={(cols, rows) => window.binder.termStart(c.id, s.cwd, c.computer, cols, rows)}
            onKey={(e) => {
              if (!(e.ctrlKey && e.code === 'Backquote')) return false;
              e.preventDefault();
              setTerm('hidden');
              composer.current?.focus();
              return true;
            }}
          />
        </div>
      )}
      {panel && renderPanel(panel)}
    </div>
  );
}

// Background shells and agents still running, one row each under the status
// row: what each is doing, and its kind, tab and running time, so one that
// hangs is plain to see. A click shows its output in /tasks.
const BG_ROWS = 4;

function BackgroundTasks({ tasks, onOpen }: { tasks: BackgroundTask[]; onOpen: (taskId?: string) => void }) {
  const shown = tasks.length > BG_ROWS ? tasks.slice(0, BG_ROWS - 1) : tasks;
  const now = Date.now();
  return (
    <div className="bg-tasks">
      {shown.map((t) => (
        <div key={t.id} className="bg-task" onClick={() => onOpen(t.id)} title="Show its output (/tasks)">
          <span className="what">
            ◷ {t.description}
            {t.progress && <span className="step"> · {t.progress}</span>}
          </span>
          <span className="meta">{taskMeta(t, now)}</span>
        </div>
      ))}
      {shown.length < tasks.length && (
        <div className="bg-task more" onClick={() => onOpen()}>
          +{plural(tasks.length - shown.length, 'more background task')}
        </div>
      )}
    </div>
  );
}

function Toast() {
  const t = useApp((st) => st.toast);
  if (!t) return null;
  return <div className={`toast${t.error ? ' error' : ''}`}>{t.text}</div>;
}
