import { test, expect } from '@playwright/test';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { launch, newSession, shot, SHOWCASE, type Launched } from './helpers';

// Settings (Binder > Settings…, ⌘,, /settings): binder's config.json.

let run: Launched | null = null;
test.afterEach(async () => {
  await run?.close();
  run = null;
});

test('changes config.json from the menu, ⌘, and /settings', async () => {
  const config = join(mkdtempSync('/tmp/bgc-'), 'config.json');
  writeFileSync(config, JSON.stringify({ permissionMode: 'plan', mine: true }));
  const saved = () => JSON.parse(readFileSync(config, 'utf8'));
  run = await launch(SHOWCASE, { BINDER_CONFIG: config });
  const { app, page, project, tmp } = run;
  const picker = page.locator('.picker');
  const row = (label: string) => picker.locator('.picker-item', { hasText: label });

  // The menu bar's Settings… opens it.
  await app.evaluate(({ Menu }) => Menu.getApplicationMenu()!.getMenuItemById('settings')!.click());
  await expect(picker.locator('.picker-title')).toHaveText(/^Settings/);
  await expect(row('Permission mode').locator('.desc')).toHaveText('plan');
  await expect(row('Sticky prompt').locator('.desc')).toHaveText('On');
  await page.screenshot({ path: shot('settings') });

  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(row('Sticky prompt').locator('.desc')).toHaveText('Off');
  expect(saved()).toEqual({ permissionMode: 'plan', mine: true, stickyPrompt: false });

  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Enter');
  await expect(picker.locator('.picker-title')).toHaveText('Permission mode');
  await expect(picker.locator('.picker-item.picked .label')).toHaveText('plan');
  await row('acceptEdits').click();
  await expect(row('Permission mode').locator('.desc')).toHaveText('acceptEdits');
  expect(saved().permissionMode).toBe('acceptEdits');

  // Add a config dir: a folder that is there, then a config dir that is not yet.
  await row('Add a config dir').click();
  await page.keyboard.type(project);
  await expect(picker.locator('.picker-item.picked .label')).toHaveText(project);
  await page.keyboard.press('Enter');
  await expect(picker.locator('.picker-title')).toHaveText(`Config dir for ${project}`);
  const account = join(tmp, 'claude-work');
  await page.keyboard.type(account);
  await expect(picker.locator('.picker-item.picked .desc')).toHaveText('Does not exist yet');
  await page.screenshot({ path: shot('settings-config-dir') });
  await page.keyboard.press('Enter');
  await expect(row(`Config dir for ${project}`).locator('.desc')).toHaveText(account);
  expect(saved().configDirs).toEqual({ [project]: account });
  await page.keyboard.press('Escape');
  await expect(picker).toHaveCount(0);

  // ⌘, opens it too; Enter on a config dir offers to remove it.
  await page.keyboard.press('Meta+Comma');
  await row(`Config dir for ${project}`).click();
  await row('Remove').click();
  await expect(row('Add a config dir')).toBeVisible();
  expect(saved()).toEqual({ permissionMode: 'acceptEdits', mine: true, stickyPrompt: false });
  await page.keyboard.press('Escape');

  // And /settings in a session.
  await newSession(page, project);
  await page.keyboard.type('/settings');
  await page.keyboard.press('Enter');
  await expect(picker.locator('.picker-title')).toHaveText(/^Settings/);
  await page.keyboard.press('Escape');
  await expect(picker).toHaveCount(0);
  await expect(page.locator('.composer textarea')).toBeFocused();
});

test('Sticky prompt and Artifacts turned back on leave config.json without their keys; the terminal row says how its command runs', async () => {
  const config = join(mkdtempSync('/tmp/bgc-'), 'config.json');
  writeFileSync(config, JSON.stringify({ mine: true }));
  const saved = () => JSON.parse(readFileSync(config, 'utf8'));
  run = await launch(SHOWCASE, { BINDER_CONFIG: config });
  const { page } = run;
  const picker = page.locator('.picker');
  const row = (label: string) => picker.locator('.picker-item', { has: page.locator('.label', { hasText: new RegExp(`^${label}$`) }) });
  await page.keyboard.press('Meta+Comma');
  for (const [label, key] of [['Sticky prompt', 'stickyPrompt'], ['Artifacts', 'artifacts']]) {
    await row(label).click();
    await expect(row(label).locator('.desc')).toHaveText('Off');
    expect(saved()).toEqual({ mine: true, [key]: false });
    await row(label).click();
    await expect(row(label).locator('.desc')).not.toHaveText('Off');
    expect(saved()).toEqual({ mine: true });
  }
  await row('Session terminal').click();
  await page.keyboard.type('exec fish -l');
  await expect(picker.locator('.picker-item', { hasText: 'Save: exec fish -l' }).locator('.desc')).toHaveText("Run with your shell ($SHELL -c) in the session's folder");
  await page.keyboard.press('Escape');
  expect(saved()).toEqual({ mine: true });
});

test('says why when config.json does not parse, and leaves it alone', async () => {
  const config = join(mkdtempSync('/tmp/bgc-'), 'config.json');
  writeFileSync(config, '{');
  run = await launch(SHOWCASE, { BINDER_CONFIG: config });
  const { page } = run;
  await page.keyboard.press('Meta+Comma');
  await expect(page.locator('div.picker-sub')).toContainText(config);
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(page.locator('div.picker-sub')).toContainText(config);
  expect(readFileSync(config, 'utf8')).toBe('{');
});

test('opens in the appearance config.json names, and switches it at once', async () => {
  const config = join(mkdtempSync('/tmp/bgc-'), 'config.json');
  writeFileSync(config, JSON.stringify({ appearance: 'dark', mine: true }));
  const saved = () => JSON.parse(readFileSync(config, 'utf8'));
  run = await launch(SHOWCASE, { BINDER_CONFIG: config });
  const { app, page } = run;
  // Playwright pins the page to light; let it follow the app's appearance.
  await page.emulateMedia({ colorScheme: null });
  const source = () => app.evaluate(({ nativeTheme }) => nativeTheme.themeSource);
  const dark = () => page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches);
  const picker = page.locator('.picker');
  const row = (label: string) => picker.locator('.picker-item', { hasText: label });
  // Auto's description says light or dark, so these match the label alone.
  const choice = (label: string) => picker.locator('.picker-item .label', { hasText: new RegExp(`^${label}$`) });

  expect(await source()).toBe('dark');
  expect(await dark()).toBe(true);

  await page.keyboard.press('Meta+Comma');
  await expect(row('Appearance').locator('.desc')).toHaveText('Dark');
  await row('Appearance').click();
  await expect(picker.locator('.picker-title')).toHaveText('Appearance');
  await expect(picker.locator('.picker-item.picked .label')).toHaveText('Dark');
  await page.screenshot({ path: shot('settings-appearance') });

  await choice('Light').click();
  await expect(row('Appearance').locator('.desc')).toHaveText('Light');
  expect(saved()).toEqual({ appearance: 'light', mine: true });
  expect(await source()).toBe('light');
  expect(await dark()).toBe(false);

  // Auto follows macOS, and leaves the key out of the file.
  await row('Appearance').click();
  await choice('Auto').click();
  await expect(row('Appearance').locator('.desc')).toHaveText('Auto');
  expect(saved()).toEqual({ mine: true });
  expect(await source()).toBe('system');
});

test('a response colors its headings until Answer colors is turned off in Settings', async () => {
  const config = join(mkdtempSync('/tmp/bgc-'), 'config.json');
  writeFileSync(config, '{}');
  run = await launch(SHOWCASE, { BINDER_CONFIG: config });
  const { page, project } = run;
  await newSession(page, project);
  await page.keyboard.type('Fix the table alignment');
  await page.keyboard.press('Enter');
  const h1 = page.locator('.md h1');
  await expect(h1).toHaveText('Table rendering', { timeout: 20000 });
  const color = (el: Element) => getComputedStyle(el).color;
  const plain = await h1.locator('xpath=..').evaluate(color);
  expect(await h1.evaluate(color)).not.toBe(plain);
  await page.screenshot({ path: shot('answer-colors') });

  await page.keyboard.press('Meta+Comma');
  const row = page.locator('.picker .picker-item', { has: page.locator('.label', { hasText: /^Answer colors$/ }) });
  await row.click();
  await expect(row.locator('.desc')).toHaveText('Off: responses are plain text color');
  expect(JSON.parse(readFileSync(config, 'utf8'))).toEqual({ answerColors: false });
  await expect(page.locator('.md-color')).toHaveCount(0);
  expect(await h1.evaluate(color)).toBe(plain);
});
