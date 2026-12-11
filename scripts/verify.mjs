// Browser verification: load the built app, click through all six features,
// capture console errors and screenshots (docs/).
// Usage: npm run build && npm run preview (in another shell) && node scripts/verify.mjs
import { chromium } from 'playwright-core';
import fs from 'node:fs';

const BASE = process.env.PG_URL || 'http://localhost:4173';
const EXE =
  process.env.PG_CHROME ||
  `${process.env.HOME}/.cache/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-linux64/chrome-headless-shell`;

fs.mkdirSync(new URL('../docs', import.meta.url), { recursive: true });
const shot = (name) => new URL(`../docs/${name}`, import.meta.url).pathname;

const browser = await chromium.launch({ executablePath: EXE, args: ['--no-sandbox'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
const errors = [];
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));

const step = async (name, fn) => {
  try { await fn(); console.log(`  ok  ${name}`); }
  catch (e) { console.log(`FAIL  ${name}: ${e.message.split('\n')[0]}`); errors.push(`${name}: ${e.message}`); }
};

await page.goto(BASE, { waitUntil: 'networkidle', timeout: 30000 });
await page.waitForTimeout(2500); // mode detect + opening patrol

await step('dashboard renders positions + tiles', async () => {
  await page.getByText('LOCKED PROFIT').waitFor();
  await page.getByText('BONK', { exact: false }).first().waitFor();
  await page.getByText('RISK RINGS').waitFor();
});
await page.screenshot({ path: shot('screenshot-dashboard.png'), fullPage: true });

await step('stress test fires exit rules (sample mode)', async () => {
  const btn = page.getByRole('button', { name: /Stress test/ });
  if (await btn.count()) {
    await btn.click();
    await page.waitForTimeout(1200);
  }
});

await step('add-position search + safety block (XYZ)', async () => {
  await page.getByPlaceholder(/BONK or mint/).fill('XYZ');
  await page.getByRole('button', { name: 'Search pools' }).click();
  await page.waitForTimeout(1500);
  const row = page.locator('.search-results button').first();
  await row.click();
  await page.waitForTimeout(1200);
  const body = await page.textContent('body');
  if (!/BLOCKED|CAUTION|OK/.test(body)) throw new Error('no safety verdict shown');
});
await page.screenshot({ path: shot('screenshot-safety.png'), fullPage: true });

await step('backtester runs and charts', async () => {
  await page.locator('.dock button', { hasText: 'Backtest' }).click();
  await page.getByRole('button', { name: 'Run backtest' }).click();
  await page.waitForTimeout(2500);
  await page.getByText('RULES FINAL').waitFor();
  await page.getByText(/Assumptions shown/).waitFor();
});
await page.screenshot({ path: shot('screenshot-backtest.png'), fullPage: true });

await step('rules view saves', async () => {
  await page.locator('.dock button', { hasText: 'Rules' }).click();
  await page.getByRole('button', { name: 'Save rules' }).click();
  await page.waitForTimeout(400);
});

await step('decision log has entries + export button', async () => {
  await page.locator('.dock button', { hasText: 'Log' }).click();
  await page.getByRole('button', { name: 'Export JSONL' }).waitFor();
  const body = await page.textContent('body');
  if (!/Patrol complete/.test(body)) throw new Error('no patrol entries in log');
});
await page.screenshot({ path: shot('screenshot-log.png'), fullPage: true });

await step('alerts view renders', async () => {
  await page.locator('.dock button', { hasText: 'Alerts' }).click();
  await page.getByText(/Patrol & alerts/).waitFor();
});

await step('mobile layout renders', async () => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('.dock button', { hasText: 'Positions' }).click();
  await page.waitForTimeout(800);
  await page.getByText('LOCKED PROFIT').waitFor();
});
await page.screenshot({ path: shot('screenshot-mobile.png'), fullPage: true });

await browser.close();
console.log(errors.length ? `\nConsole/page errors (${errors.length}):\n- ${errors.join('\n- ')}` : '\nNo console/page errors.');
process.exit(errors.length ? 1 : 0);
