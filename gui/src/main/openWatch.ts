import type { ChildProcess } from 'node:child_process';
import type { SessionRow } from '../shared/api';
import { onLines } from './lines';

// A computer's open sessions as they change: `binder sessions --watch` there
// (bindertui's docs/session-registry.md), started again when it ends. A binder
// from before the registry refuses the flag: `emit(null)` says so, once.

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
          if (Array.isArray(rows)) this.say(rows as SessionRow[]);
          else if (/^Unknown: binder sessions/.test(String((rows as { error?: unknown } | null)?.error ?? ''))) unsupported = true;
        });
        child.on('close', () => {
          if (this.child === child) this.child = null;
          if (this.stopped) return;
          if (unsupported) return this.say(null);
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
