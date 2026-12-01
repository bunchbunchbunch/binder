# Session registry: design and build plan

## Why

Binder has no single answer to "which sessions exist and which are open". The TUI treats a
live process as open, the Mac app treats its own `layout.json` as open, and outside clients
(a todo app that links tasks to sessions, the phone client) keep their own pointers. A
session started on one surface does not appear on another, closing means something
different on each, and links held outside binder go stale when a session changes id.

## Goals

1. **One registry per computer**, owned by binder, read by every surface through
   `binder sessions` (and the gateway's `list` for the phone).
2. **Open is one shared fact.** A session started or reopened on any surface is open on all
   of them. Closing it on any surface removes it from every open list. A closed session is
   still found by search and by folder, and opening it makes it open again.
3. **Browse by folder.** Start from a list of folders, pick one, see all of its sessions,
   open and closed.
4. **Links survive id changes.** When a session clears or forks in place into a new id, the
   registry records it, so an outside link to the old id can find the current one.

## Non-goals

- A registry on any server, or a list that shows while the computer is offline.
- A daemon. Binder must keep working with no long-running process besides the hosts.
- SQLite or any new dependency.
- Binder knowing anything about todos. Outside clients join their own data to session ids.
- More than one linked session per todo, starting Codex from the Mac app, paging of
  snapshots, trimming event logs, cloud sessions.

## Anti-goals

- A session must never close itself. A host that exits when idle, crashes, or is restarted
  for a new build leaves its session open.
- No surface may keep a private list of what is open.

## The three states

| State | In open lists | In search and folders | How |
|---|---|---|---|
| Open | yes | yes | started or reopened anywhere |
| Closed | no | yes | closed anywhere |
| Archived | no | only on request | `--archive`, unchanged |

Open does not mean running. An open session with no live host starts its host when someone
looks at it.

## Registry (`src/sessions.ts`)

`SessionRecord` gains:

- `open?: boolean`: absent means closed.
- `became?: string`: the id this session turned into in place (`/clear`, `/fork`).

**Writes.** Every change to `sessions.json` goes through one `updateSessions(fn)`: take a
lock file (`sessions.json.lock`, created with `wx`, considered stale after a few seconds,
short synchronous retries), read, apply, write to a temp file, rename over the index.
`upsertSession` and the new functions use it. Several hosts write on every prompt today
with no lock, so updates can be lost; this fixes that.

**When open changes.**

| Event | Effect |
|---|---|
| A host starts on a session (TUI, `binder host`, gateway `open`) | that id: open |
| `/clear` | old id: closed, `became` = new id. New id: open |
| `/fork` (in place) | old id: closed, `became` = new id. New id: open |
| `/resume` (in place) | old id: closed. Target: open |
| `binder --fork-session` (new process) | new id: open. Original untouched |
| Explicit close (below) | closed |
| TUI quit, or its terminal tab closing (SIGHUP) | closed |
| `binder host` exit for idle, restart, SIGTERM, crash | no change |
| Archive | closed as well |

**Rows.** A listed session counts as open when its record says so or a live host has it (so
hosts started before this change show as open with no migration).

## Listing (`src/remote/serve.ts` `listSessions`, `src/transcripts.ts`)

- **One merge for every caller.** The TUI's `/resume`, `binder sessions` and the gateway's
  `list` all use `listSessions` with the same sources: every known config dir, interactive
  sessions only, binder's index, live sockets. The gateway keeps its `roots` filter.
- **Scan cache.** `listTranscripts` re-reads the head and tail of every transcript on every
  call. Cache each file's summary in `transcripts-cache.json` in the state dir, keyed by
  path and reused while size and mtime match. Written atomically; it is a cache, so no lock.
- **Row fields added:** `open`, `agent`, `became`, and `folder`: the folder the session is
  grouped under. For a session in a git worktree that is the main repository's root (read
  from the worktree's `.git` file, no subprocess; cache it with the scan), otherwise its
  `cwd`.
- **Caps.** The 300 and 150 caps move to the callers that need them (the gateway's flat
  list). Folder counts are computed over everything.

## `binder sessions`

All output is JSON, as today. Existing flags keep working.

| Command | Output |
|---|---|
| `binder sessions` | every row, as today, with the new fields |
| `binder sessions --open` | open rows only |
| `binder sessions --folders` | `[{folder, open, closed, lastUsedAt}]`, most recent first, archived left out |
| `binder sessions --folder PATH` | rows grouped under that folder, open first, archived left out |
| `binder sessions --close ID [--force]` | closes it: asks its host if one is live, else clears the flag. `{message}` or `{error}` |
| `binder sessions --resolve ID` | `{id}`: the end of the `became` chain (the id itself if it never changed) |
| `binder sessions --watch` | one JSON line of the open rows now, then another whenever they change |

`--watch` watches the index and the socket dir (`fs.watch`, debounced) and also re-checks
live and running state every few seconds; it prints only when the line would differ, with
an empty line now and then as a keep-alive (a closed pipe only shows on a write). It runs
until its stdout closes, so it works unchanged over SSH.

## Closing (`src/host.ts`, `src/remote/hostServer.ts`)

- New host request `close {force?}`: refuses while a turn is running or a prompt is queued
  unless `force`; otherwise marks the session closed, replies, and shuts the host down.
- The TUI's quit path marks closed, then exits as today.
- Opening by id never follows `became`: a closed pre-clear session can still be reopened as
  itself. Clients that hold a link call `--resolve` first.

## Gateway and protocol (`src/remote/serve.ts`, `src/remote/wire.ts`, `docs/remote-protocol.md`)

- `list` takes an optional `view`: `open`, `folders`, or `folder` with `folder: PATH`.
  Without it, the flat list as today.
- New request `close {sessionId, force?}`.
- The protocol doc's `Session` shape is brought up to date (`branch`, `archived`, `open`,
  `agent`, `became`, `folder`). The same shapes change in `gui/src/shared/`.

## Surfaces

**TUI `/resume` panel (`src/ui/panels.tsx`).** Two views are added to the existing scopes:
Open (the open set) and Folders (folder list, then that folder's sessions, open first).

**Mac app (`gui/`).**

- The sidebar's session list is the registry's open set on every configured computer, fed
  by `binder sessions --watch` (locally and over SSH), not by which connections this window
  holds. A session the app is not attached to shows as a plain row (title, folder, running
  or idle) and attaches when selected, starting its host if needed.
- Closing a session in the app sends the host `close` (asking first when a turn is running)
  so it closes everywhere. A session closed elsewhere leaves the sidebar.
- `layout.json` keeps order, the active session and the split. It no longer decides what is
  open. On launch the app attaches to the layout's sessions that are open and live; the
  rest of the open set appears unattached.
- The session switcher gains a Folders view: folders, then a folder's sessions (open and
  closed), Enter to open, and a key to start a new session there.
- Rows show the agent when it is Codex.
- The control socket's `close` request performs the real close.

**Outside clients** read the same commands. A client that links its own records to a
session stores the id, calls `--resolve` before opening, and updates its stored id when the
answer differs.

## Where sessions run

A laptop often wants its sessions to run somewhere else: a desktop that stays on, a second
machine kept for testing. The Mac app can already do this over SSH (`computers` and
`defaultComputer` in `config.json`, `binder start` and `binder attach` on the far side), but
only by hand-editing the config, and the TUI cannot do it at all: `binder` in a terminal
always runs the session on the computer it was typed on. Both apps should let you say "run
here" or "run there", and remember it.

**Config (unchanged shape, now read by both apps).** `computers`: SSH destinations.
`defaultComputer`: where new sessions start; absent means this computer.

**TUI.**

- **Viewer mode.** The TUI can drive a session it does not host. `ViewerHost` offers the
  part of `SessionHost` the UI uses, backed by a host socket connection
  (`docs/remote-protocol.md`, section 4): state comes from the snapshot and patches, actions
  go out as requests. Anything the wire clips (long tool output, images) is fetched on
  demand with the requests the Mac app already uses.
- **Local use of it.** `binder <id>` for a session another binder or a `binder host`
  already runs attaches as a viewer instead of refusing. This is what makes "open anywhere,
  look from anywhere" true in a terminal.
- **Another computer.** `binder --on NAME [args]` (or a `defaultComputer`, overridden by
  `binder --here`) runs `ssh NAME binder start ...` to make sure a host serves the session
  there, then attaches the local TUI as a viewer through `ssh NAME binder attach ID`. One
  shared SSH connection per computer (`ControlMaster`), as the Mac app does. The folder is
  the same path under that computer's home, as the Mac app maps it.
- **Lists.** The `/resume` panel's Open and Folders views and `binder sessions --on NAME`
  read that computer's registry; with computers configured, rows carry the computer's name.
- **Leaving.** Quitting a viewer detaches; it does not close the session. `/close` (new,
  both modes) closes it. A TUI that hosts its session still closes it on quit, as above.

**Mac app.** Settings gains a Computers section: add or remove an SSH destination (checked
by running `binder sessions --open` there), and choose where new sessions start (This Mac
or one of them). It edits `config.json`; nothing else about remote sessions changes.

## Phases

Each phase ends with the package's tests and typecheck passing.

Done: 1, 2 and 5. Not started: 3 (outside clients) and 4 (TUI viewer mode and `--on`).

1. **Registry core (`tui/`).** Locked atomic writes, the new fields, the open and close
   rules, the scan cache, the single merge, the `binder sessions` flags, the host `close`
   request. Tests: lock under concurrent writers, each row of the open table, `became`
   chains and `--resolve`, folder grouping including worktrees, cache reuse and
   invalidation, close refused mid-turn.
2. **Binder surfaces.** (a) `/resume` panel views, gateway `list` views and `close`,
   protocol doc. (b) Mac app sidebar, close, layout, Folders view, e2e tests.
3. **Outside clients** (separate repositories): a sessions view with Open and Folders,
   close, and link following through `--resolve`.
4. **TUI viewer mode and `--on`** (`tui/`, after 2a): `ViewerHost`, attaching to a session
   hosted elsewhere on this computer, then over SSH, `/close`, lists from another computer.
5. **Mac app Computers settings** (`gui/`, after 2b).
