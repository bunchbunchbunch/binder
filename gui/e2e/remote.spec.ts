import { test, expect } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { launch, newSession, ROOT, shot, SHOWCASE, type Launched } from './helpers';

// Sessions on another computer (config.json's computers) beside this Mac's,
// over e2e/fixtures/fake-ssh: it runs that computer's `binder start`,
// `binder attach` and `binder sessions` here, with that computer's own state.

let run: Launched | null = null;
let remote: string | null = null;
test.afterEach(async () => {
  await run?.close();
  run = null;
  // The other computer's hosts.
  const sock = remote && join(remote, 'mini/s/sock');
  if (sock && existsSync(sock)) {
    for (const f of readdirSync(sock).filter((n) => n.endsWith('.pid'))) {
      try {
        process.kill(Number(readFileSync(join(sock, f), 'utf8')), 'SIGTERM');
      } catch {
        // gone already
      }
    }
  }
  remote = null;
});

function computers(dir: string, names: string[], defaultComputer?: string) {
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ computers: names, ...(defaultComputer && { defaultComputer }) }));
  remote = join(dir, 'remote');
  // Hosts outlive the relaunch below: the other computer is a login shell away.
  return { BINDER_CONFIG: join(dir, 'config.json'), BINDER_SSH: join(ROOT, 'e2e/fixtures/fake-ssh'), FAKE_SSH_ROOT: remote, BINDER_HOST_IDLE_MS: '60000' };
}

const sockets = (dir: string) => (existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.sock')) : []);

test("runs a session on another computer beside this Mac's, labeled, and brings both back after a relaunch", async () => {
  const dir = mkdtempSync('/tmp/bgr-');
  const env = computers(dir, ['mini']);
  run = await launch(SHOWCASE, env);
  const { page, project } = run;

  // ⌘N offers the typed folder on each computer that has it.
  await page.keyboard.press('Meta+n');
  await page.locator('.picker-search').fill(project);
  await expect(page.locator('.picker-item .label', { hasText: 'Start in' })).toHaveText([`Start in ${project}`, `Start in ${project} on mini`], { timeout: 20000 });
  await page.locator('.picker-item', { hasText: `Start in ${project} on mini` }).click();
  await page.locator('.session:not([hidden]) .composer textarea').waitFor({ state: 'visible', timeout: 30000 });
  await page.keyboard.type('Fix the table alignment');
  await page.keyboard.press('Enter');
  await expect(page.locator('.md h1')).toHaveText('Table rendering', { timeout: 20000 });
  await expect(page.locator('.session-row.active .computer')).toHaveText('mini');
  // Its host runs there, not here.
  expect(sockets(join(remote!, 'mini/s/sock'))).toHaveLength(1);
  expect(sockets(join(run.tmp, 's/sock'))).toHaveLength(0);

  // One here too: unlabeled.
  await newSession(page, project);
  await page.keyboard.type('Summarize it');
  await page.keyboard.press('Enter');
  await expect(page.locator('.session:not([hidden]) .md h1')).toHaveText('Table rendering', { timeout: 20000 });
  await expect(page.locator('.session-row.active .computer')).toHaveCount(0);
  expect(sockets(join(run.tmp, 's/sock'))).toHaveLength(1);
  await page.screenshot({ path: shot('computers') });

  await run.quitApp();
  const tmp = run.tmp;
  run = await launch(SHOWCASE, env, { reuse: tmp });
  const back = run.page;
  const miniRow = back.locator('.session-row', { hasText: 'Fix the table alignment' });
  await expect(miniRow.locator('.computer')).toHaveText('mini', { timeout: 20000 });
  await expect(back.locator('.session-row.active .title')).toHaveText(/Summarize it$/, { timeout: 20000 });

  // ⌘W lets the mini's session go, and ⌘K finds it by the computer's name.
  await miniRow.click();
  await expect(back.locator('.session:not([hidden]) .md h1')).toHaveText('Table rendering');
  await back.keyboard.press('Meta+w');
  await expect(miniRow).toHaveCount(0);
  await back.keyboard.press('Meta+k');
  await back.locator('.picker-search').fill('mini');
  await expect(back.locator('.picker-item.picked .label')).toHaveText('Fix the table alignment');
  await expect(back.locator('.picker-item.picked .desc')).toContainText('mini · live');
  await back.keyboard.press('Enter');
  await expect(back.locator('.session:not([hidden]) .md h1')).toHaveText('Table rendering', { timeout: 20000 });
  await expect(back.locator('.session-row.active .computer')).toHaveText('mini');
});

/** One request on the app's control socket (BINDER_GUI_SOCKET); resolves with its reply. */
function control(tmp: string, req: object): Promise<Record<string, unknown>> {
  return new Promise((done, fail) => {
    const s = connect(join(tmp, 'gui', 'control.sock'));
    let out = '';
    s.on('data', (d) => (out += d));
    s.on('end', () => done(JSON.parse(out)));
    s.on('error', fail);
    s.write(JSON.stringify(req) + '\n');
  });
}

test('with defaultComputer, ⌘N and the control socket start new sessions there', async () => {
  const dir = mkdtempSync('/tmp/bgr-');
  run = await launch(SHOWCASE, computers(dir, ['mini'], 'mini'));
  const { page, project } = run;

  // The default computer's row comes first, so Enter starts there.
  await page.keyboard.press('Meta+n');
  await page.locator('.picker-search').fill(project);
  await expect(page.locator('.picker-item .label', { hasText: 'Start in' })).toHaveText([`Start in ${project} on mini`, `Start in ${project}`], { timeout: 20000 });
  await page.keyboard.press('Enter');
  await page.locator('.session:not([hidden]) .composer textarea').waitFor({ state: 'visible', timeout: 30000 });
  await expect(page.locator('.session-row.active .computer')).toHaveText('mini');
  expect(sockets(join(remote!, 'mini/s/sock'))).toHaveLength(1);

  // A session the control socket names that the window does not know (a todo's) starts there too.
  expect(await control(run.tmp, { t: 'open', cwd: project, sessionId: randomUUID(), draft: 'From a todo' })).toEqual({ ok: true });
  await expect(page.locator('.session-row.active .computer')).toHaveText('mini', { timeout: 30000 });
  await expect(page.locator('.session:not([hidden]) .composer textarea')).toHaveValue('From a todo', { timeout: 30000 });
  await expect.poll(() => sockets(join(remote!, 'mini/s/sock')).length, { timeout: 20000 }).toBe(2);
  expect(sockets(join(run.tmp, 's/sock'))).toHaveLength(0);
});

test("a computer that cannot be reached says why, and this Mac's sessions still list", async () => {
  const dir = mkdtempSync('/tmp/bgr-');
  run = await launch(SHOWCASE, computers(dir, ['offline']));
  const { page, project } = run;
  await newSession(page, project);
  await page.keyboard.type('Fix the table alignment');
  await page.keyboard.press('Enter');
  await expect(page.locator('.md h1')).toHaveText('Table rendering', { timeout: 20000 });
  await page.keyboard.press('Meta+w');
  await page.keyboard.press('Meta+k');
  await expect(page.locator('.picker-item', { hasText: 'Fix the table alignment' })).toBeVisible();
  await expect(page.locator('.picker')).toContainText('offline: ssh: connect to host offline port 22: Operation timed out');
});

test("the simulator pane's Show Claude refuses a session on another computer: the simulator is this Mac's", async () => {
  const dir = mkdtempSync('/tmp/bgr-');
  const sim = join(dir, 'sim.json');
  const log = join(dir, 'xcrun.log');
  writeFileSync(sim, JSON.stringify({ devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-27-2': [{ udid: 'B1', name: 'iPhone 17', state: 'Booted' }] } }));
  run = await launch(SHOWCASE, { ...computers(dir, ['mini']), BINDER_XCRUN: join(ROOT, 'e2e/fakeXcrun.mjs'), BINDER_FAKE_SIM: sim, BINDER_FAKE_SIM_LOG: log, BINDER_FAKE_SIM_IMAGE: join(ROOT, '../tui/fixtures/orange.png') });
  const { page, project } = run;
  await page.keyboard.press('Meta+n');
  await page.locator('.picker-search').fill(project);
  await page.locator('.picker-item', { hasText: `Start in ${project} on mini` }).click();
  await page.locator('.session:not([hidden]) .composer textarea').waitFor({ state: 'visible', timeout: 30000 });
  await page.keyboard.type('/simulator');
  await page.keyboard.press('Enter');
  const pane = page.locator('.sim-pane');
  await expect(pane.locator('.sim-screen img')).toBeVisible({ timeout: 20000 });
  const png = () => readFileSync(log, 'utf8').split('\n').filter((l) => l.includes('--type=png')).length;
  await pane.locator('button.show-claude').click();
  await expect(page.locator('.toast')).toHaveText('The simulator runs on this Mac: show it to a session here');
  expect(png()).toBe(0);
});

test('Settings adds a computer once it answers, picks where new sessions start, and removes it, without a restart', async () => {
  const dir = mkdtempSync('/tmp/bgr-');
  const env = computers(dir, []);
  writeFileSync(env.BINDER_CONFIG, JSON.stringify({ mine: true }));
  const saved = () => JSON.parse(readFileSync(env.BINDER_CONFIG, 'utf8'));
  run = await launch(SHOWCASE, env);
  const { page, project } = run;
  const picker = page.locator('.picker');
  const row = (label: string) => picker.locator('.picker-item', { hasText: label });
  const startRows = async () => {
    await page.keyboard.press('Meta+n');
    await page.locator('.picker-search').fill(project);
    const labels = page.locator('.picker-item .label', { hasText: 'Start in' });
    await expect(labels.first()).toBeVisible({ timeout: 20000 });
    return labels;
  };

  await page.keyboard.press('Meta+Comma');
  await row('Add a computer').click();
  await expect(picker.locator('.picker-title')).toHaveText('Add a computer');

  // One that does not answer says why and is not saved.
  await page.locator('.picker-search').fill('offline');
  await page.keyboard.press('Enter');
  await expect(picker.locator('.picker-sub')).toHaveText('offline: ssh: connect to host offline port 22: Operation timed out', { timeout: 20000 });
  expect(saved()).toEqual({ mine: true });

  await page.locator('.picker-search').fill('mini');
  await expect(picker.locator('.picker-item.picked .label')).toHaveText('Add: mini');
  await page.keyboard.press('Enter');
  await expect(row('Computer mini')).toBeVisible({ timeout: 30000 });
  expect(saved()).toEqual({ mine: true, computers: ['mini'] });
  await expect(row('New sessions start on').locator('.desc')).toHaveText('This Mac');

  await row('New sessions start on').click();
  await row('mini').click();
  await expect(row('New sessions start on').locator('.desc')).toHaveText('mini');
  expect(saved()).toEqual({ mine: true, computers: ['mini'], defaultComputer: 'mini' });
  await page.screenshot({ path: shot('settings-computers') });
  await page.keyboard.press('Escape');

  // ⌘N offers it at once, first.
  await expect(await startRows()).toHaveText([`Start in ${project} on mini`, `Start in ${project}`], { timeout: 20000 });
  await page.keyboard.press('Escape');

  // Removing the default one starts new sessions on this Mac again.
  await page.keyboard.press('Meta+Comma');
  await row('Computer mini').click();
  await row('Remove').click();
  await expect(row('Computer mini')).toHaveCount(0);
  await expect(row('New sessions start on')).toHaveCount(0);
  expect(saved()).toEqual({ mine: true });
  await page.keyboard.press('Escape');
  await expect(await startRows()).toHaveText([`Start in ${project}`]);
});
