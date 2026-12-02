import { test, expect } from '@playwright/test';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { BINDERTUI, launch, newSession, SHOWCASE, shot, tuiFixture, type Launched } from './helpers';

// The session registry (bindertui's docs/session-registry.md) in the app: the
// sidebar is every open session, whichever surface opened it; closing one
// closes it everywhere; open sessions come back whatever became of their hosts.

let run: Launched | null = null;
test.afterEach(async () => {
  await run?.close();
  run = null;
});

const BIN = join(BINDERTUI, 'bin/binder.mjs');

// binder as another surface (a terminal, a script) would run it, on the app's state.
function outside(r: Launched, fixture: string) {
  const env = { ...process.env, BINDER_STATE_DIR: join(r.tmp, 's'), CLAUDE_CONFIG_DIR: join(r.tmp, 'claude'), BINDER_CONFIG: '/nonexistent/binder-config.json', BINDER_CLAUDE_BIN: join(BINDERTUI, 'test/fakeClaude.mjs'), BINDER_FAKE_FIXTURE: fixture, BINDER_GH: '/nonexistent/gh' };
  return {
    sessions: (...args: string[]) => JSON.parse(execFileSync(process.execPath, [BIN, 'sessions', ...args], { encoding: 'utf8', env })),
    // A host no app started: it stays until closed (run.close() ends what is left).
    host: (sessionId: string, cwd: string) => void spawn(process.execPath, [BIN, 'host', '--session-id', sessionId], { cwd, env, stdio: 'ignore', detached: true }).unref(),
  };
}

const hostPids = (r: Launched): number[] => {
  const sock = join(r.tmp, 's', 'sock');
  return existsSync(sock) ? readdirSync(sock).filter((n) => n.endsWith('.pid')).map((n) => Number(readFileSync(join(sock, n), 'utf8'))) : [];
};

test('a session opened outside the app shows in the sidebar, attaches when selected, and leaves when closed elsewhere', async () => {
  run = await launch(tuiFixture('two-turns-stdin.jsonl'));
  const { page, project } = run;
  const out = outside(run, tuiFixture('two-turns-stdin.jsonl'));
  const a = '00000000-0000-4000-8000-0000000000c1';
  const b = '00000000-0000-4000-8000-0000000000c2';
  await expect(page.locator('.session-row')).toHaveCount(0);

  out.host(a, project);
  const row = page.locator('.session-row');
  await expect(row).toHaveCount(1, { timeout: 20000 });
  await expect(row).toHaveClass(/unattached/);
  // Nothing attached, nothing on screen.
  await expect(page.locator('.session:not([hidden])')).toHaveCount(0);
  await page.screenshot({ path: shot('sidebar-unattached') });

  // Selecting it attaches, and it works.
  await row.click();
  await page.locator('.session:not([hidden]) .composer textarea').waitFor({ state: 'visible', timeout: 30000 });
  await expect(row).not.toHaveClass(/unattached/);
  await page.keyboard.type('Say A');
  await page.keyboard.press('Enter');
  await expect(page.locator('.session:not([hidden]) .md').last()).toHaveText('A', { timeout: 20000 });

  // Another one arrives, and is closed elsewhere before anyone looks at it.
  out.host(b, project);
  await expect(page.locator('.session-row')).toHaveCount(2, { timeout: 20000 });
  expect(out.sessions('--close', b)).toEqual({ message: 'Closed' });
  await expect(page.locator('.session-row')).toHaveCount(1, { timeout: 20000 });

  // The attached one closed elsewhere: its host ends, and its row goes too.
  expect(out.sessions('--close', a)).toEqual({ message: 'Closed' });
  await expect(page.locator('.session-row')).toHaveCount(0, { timeout: 20000 });
  await expect(page.locator('.session')).toHaveCount(0);
});

/** One request on the app's control socket (BINDER_GUI_SOCKET); resolves with its reply. */
function control(r: Launched, req: object): Promise<Record<string, unknown>> {
  return new Promise((done, fail) => {
    const s = connect(join(r.tmp, 'gui', 'control.sock'));
    let out = '';
    s.on('data', (d) => (out += d));
    s.on('end', () => done(JSON.parse(out)));
    s.on('error', fail);
    s.write(JSON.stringify(req) + '\n');
  });
}

test('the control socket leaves a running turn alone unless the close is forced', async () => {
  // Slow enough that the turn is still running at both requests.
  run = await launch(SHOWCASE, { BINDER_FAKE_DELAY_MS: '400' });
  const { page, project } = run;
  const out = outside(run, SHOWCASE);
  await newSession(page, project);
  await page.keyboard.type('Fix the table alignment');
  await page.keyboard.press('Enter');
  await expect(page.locator('.session-row.active .title')).toContainText('⏳');
  const [{ id: sessionId }] = out.sessions('--open') as { id: string }[];

  expect(await control(run, { t: 'close', sessionId })).toEqual({ ok: false, error: 'A turn is running in that session' });
  await expect(page.locator('.session-row')).toHaveCount(1);
  expect(await control(run, { t: 'close', sessionId, force: true })).toEqual({ ok: true, closed: true });
  await expect(page.locator('.session-row')).toHaveCount(0);
  await expect.poll(() => out.sessions('--open')).toEqual([]);
  await expect.poll(() => hostPids(run!)).toEqual([]);
});

test('⌘W closes the session on every surface and ends its host; a running turn asks first', async () => {
  // Slow enough that the turn is still running at the first ⌘W.
  run = await launch(SHOWCASE, { BINDER_FAKE_DELAY_MS: '400' });
  const { page, project } = run;
  const out = outside(run, SHOWCASE);
  await newSession(page, project);
  await page.keyboard.type('Fix the table alignment');
  await page.keyboard.press('Enter');
  await expect(page.locator('.session-row.active .title')).toContainText('⏳');
  expect((out.sessions('--open') as { live: boolean }[]).map((r) => r.live)).toEqual([true]);
  const [pid] = hostPids(run);

  await page.keyboard.press('Meta+w');
  await expect(page.locator('.toast')).toHaveText('A turn is running. Close again to stop it and close the session');
  await expect(page.locator('.session-row')).toHaveCount(1);
  await page.keyboard.press('Meta+w');
  await expect(page.locator('.session-row')).toHaveCount(0);
  await expect.poll(() => out.sessions('--open')).toEqual([]);
  await expect
    .poll(() => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    })
    .toBe(false);
  // It stays closed: the feed does not bring the row back.
  await new Promise((r) => setTimeout(r, 1000));
  await expect(page.locator('.session-row')).toHaveCount(0);
});

test('open sessions come back after a relaunch even when their hosts exited; one not on screen attaches when selected', async () => {
  run = await launch(SHOWCASE);
  const other = join(run.tmp, 'other');
  mkdirSync(other);
  await newSession(run.page, run.project);
  await run.page.keyboard.type('Fix the table alignment');
  await run.page.keyboard.press('Enter');
  await expect(run.page.locator('.session:not([hidden]) .md h1')).toHaveText('Table rendering', { timeout: 20000 });
  await newSession(run.page, other);
  await run.page.keyboard.type('Second session');
  await run.page.keyboard.press('Enter');
  await expect(run.page.locator('.session:not([hidden]) .md h1')).toHaveText('Table rendering', { timeout: 20000 });

  // The app quits and both hosts end (as when idle): the sessions stay open.
  await run.quitApp();
  for (const pid of hostPids(run)) process.kill(pid, 'SIGTERM');
  await expect.poll(() => hostPids(run!).length).toBe(0);
  const tmp = run.tmp;
  run = await launch(SHOWCASE, {}, { reuse: tmp });
  const { page } = run;
  await expect(page.locator('.session-row')).toHaveCount(2, { timeout: 20000 });
  // Last time's order; the one that was on screen is resumed, the other waits.
  await expect(page.locator('.session-row').nth(0)).toHaveClass(/unattached/);
  await expect(page.locator('.session-row').nth(0).locator('.title')).toHaveText(/Fix the table alignment$/);
  await expect(page.locator('.session-row.active .title')).toHaveText(/Second session$/, { timeout: 20000 });
  await expect(page.locator('.session:not([hidden]) .md h1')).toHaveText('Table rendering', { timeout: 20000 });
  expect(hostPids(run)).toHaveLength(1);

  await page.locator('.session-row').nth(0).click();
  await expect(page.locator('.session-row').nth(0)).not.toHaveClass(/unattached/, { timeout: 20000 });
  await expect(page.locator('.session:not([hidden])')).toContainText('Fix the table alignment', { timeout: 20000 });
});

test('⌘K ⌃F browses by folder: the folders, one folder with its open sessions first, and ⌃N starts a session there', async () => {
  run = await launch(SHOWCASE);
  const { page } = run;
  const project = realpathSync(run.project);
  const other = join(realpathSync(run.tmp), 'other');
  mkdirSync(other);
  await newSession(page, project);
  await page.keyboard.type('Fix the table alignment');
  await page.keyboard.press('Enter');
  await expect(page.locator('.session:not([hidden]) .md h1')).toHaveText('Table rendering', { timeout: 20000 });
  await newSession(page, other);
  await page.keyboard.type('Second session');
  await page.keyboard.press('Enter');
  await expect(page.locator('.session:not([hidden]) .md h1')).toHaveText('Table rendering', { timeout: 20000 });
  // Closed (once its turn is over): it stays in its folder's list, after the open ones.
  await expect(page.locator('.session-row.active .title')).not.toContainText('⏳', { timeout: 20000 });
  await page.keyboard.press('Meta+w');
  await expect(page.locator('.session-row')).toHaveCount(1);

  await page.keyboard.press('Meta+k');
  await page.keyboard.press('Control+f');
  await expect(page.locator('.picker-title')).toContainText('folders');
  const items = page.locator('.picker-item');
  await expect(items).toHaveCount(2);
  await expect(items.filter({ hasText: project })).toContainText('1 open');
  await expect(items.filter({ hasText: other })).toContainText('1 closed');
  await page.screenshot({ path: shot('switcher-folders') });

  await page.locator('.picker-search').fill('other');
  await expect(items).toHaveCount(1);
  await page.keyboard.press('Enter');
  await expect(items).toHaveCount(1);
  await expect(items.first().locator('.label')).toHaveText('Second session');
  // Esc goes back to the folders.
  await page.keyboard.press('Escape');
  await expect(items).toHaveCount(2);
  await page.locator('.picker-search').fill('other');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Control+n');
  await expect(page.locator('.picker-item')).toHaveCount(0);
  await expect(page.locator('.session-row')).toHaveCount(2, { timeout: 20000 });
  await expect(page.locator('.session-row.active .sub')).toContainText('other');
});
