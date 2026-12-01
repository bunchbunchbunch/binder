import type { ChildProcess } from 'node:child_process';
import type { SessionRow } from '../shared/api';
import { onLines } from './lines';

// A computer's open sessions as they change: `binder sessions --watch` there
// (bindertui's docs/session-registry.md), started again when it ends. A binder
// from before the registry cannot say: it refuses the flag, or ignores it,
// prints every session and exits. `emit(null)` says so, once.

const RETRY_MS = 5000;

export class OpenWatch {
  private child: ChildProcess | null = null;
  private retry: NodeJS.Timeout | undefined;
  private stopped = false;
  // What was last said, for a page that starts over.
  last: SessionRow[] | null | undefined;

  constructor(
    // Starts the watcher: the local binder, or ssh running the one there.
    private readonly start: () => Promise<ChildProcess>,
    private readonly emit: (rows: SessionRow[] | null) => void,
  ) {
    this.run();
  }

  private say(rows: SessionRow[] | null): void {
    this.last = rows;
    this.emit(rows);
  }

  private run(): void {
    if (this.stopped) return;
    this.start().then(
      (child) => {
        if (this.stopped) return void child.kill();
        this.child = child;
        let unsupported = false;
        child.on('error', () => {});
        child.stderr?.on('data', () => {});
        // Empty lines are keep-alives.
        onLines(child.stdout!, (line) => {
          if (!line.trim()) return;
          let rows: unknown;
          try {
            rows = JSON.parse(line);
          } catch {
            return;
          }
          // Rows with no `open` are an older binder's whole list, not the open set.
          if (Array.isArray(rows)) {
            if ((rows as SessionRow[]).some((r) => r.open === undefined)) unsupported = true;
            else if (!unsupported) this.say(rows as SessionRow[]);
          } else if (/^Unknown: binder sessions/.test(String((rows as { error?: unknown } | null)?.error ?? ''))) unsupported = true;
        });
        child.on('close', (code) => {
          if (this.child === child) this.child = null;
          if (this.stopped) return;
          // A watcher never ends by itself: one that exits cleanly was an older binder printing its list.
          if (unsupported || code === 0) return this.say(null);
          this.again();
        });
      },
      () => this.again(),
    );
  }

  private again(): void {
    if (!this.stopped) this.retry = setTimeout(() => this.run(), RETRY_MS);
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.retry);
    this.child?.kill();
  }
}
