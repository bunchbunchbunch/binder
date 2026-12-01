import { describe, it, expect } from 'vitest';
import { spawn } from 'node:child_process';
import type { SessionRow } from '../src/shared/api';
import { OpenWatch } from '../src/main/openWatch';

// What `binder sessions --watch` prints, from a stand-in process.
const prints = (script: string) => () => Promise.resolve(spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] }));
const row = (id: string, extra: Partial<SessionRow> = {}) => ({ id, cwd: '/tmp', title: id, live: true, running: false, lastUsedAt: '', ...extra });

async function said(script: string, count: number): Promise<(SessionRow[] | null)[]> {
  const out: (SessionRow[] | null)[] = [];
  const w = new OpenWatch(prints(script), (rows) => out.push(rows));
  const start = Date.now();
  while (out.length < count && Date.now() - start < 5000) await new Promise((r) => setTimeout(r, 20));
  // Nothing more follows.
  await new Promise((r) => setTimeout(r, 200));
  w.stop();
  return out;
}

describe('the open-sessions feed', () => {
  it('passes on each line of open rows, skipping keep-alives', async () => {
    const lines = [JSON.stringify([row('a', { open: true })]), '', JSON.stringify([])];
    const out = await said(`for (const l of ${JSON.stringify(lines)}) console.log(l); setTimeout(() => {}, 3000);`, 2);
    expect(out.map((rows) => rows?.map((r) => r.id))).toEqual([['a'], []]);
  });

  it('says a binder from before the registry cannot tell: one that refuses the flag', async () => {
    const out = await said(`console.log(JSON.stringify({ error: 'Unknown: binder sessions --watch (--search TEXT)' })); process.exit(1);`, 1);
    expect(out).toEqual([null]);
  });

  it('and one that ignores the flag, prints every session and exits', async () => {
    const out = await said(`console.log(JSON.stringify(${JSON.stringify([row('a'), row('b')])}));`, 1);
    expect(out).toEqual([null]);
  });
});
