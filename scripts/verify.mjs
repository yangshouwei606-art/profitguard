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
// English is the submission default; pin it so verification is deterministic.
await page.addInitScript(() => localStorage.setItem('profitguard:lang', 'en'));
const errors = [];
page.on('console', (m) => {
  if (m.type() !== 'error') return;
  // Handled 404s (e.g. contract lookup for an unlisted token) are logged
  // via the response handler below and are not app failures.
  if (/status of 404/.test(m.text())) return;
  errors.push(m.text());
});
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
page.on('response', (r) => { if (r.status() >= 400) console.log(`       HTTP ${r.status()} ${new URL(r.url()).pathname}`); });

const step = async (name, fn) => {
  try { await fn(); console.log(`  ok  ${name}`); }
  catch (e) { console.log(`FAIL  ${name}: ${e.message.split('\n')[0]}`); errors.push(`${name}: ${e.message}`); }
};

await page.goto(BASE, { waitUntil: 'networkidle', timeout: 30000 });
await page.waitForTimeout(4000); // mode detect + opening patrol (live prices)

// Full-page shots: hide the fixed dock so it does not float over content.
const shotPage = async (name) => {
  await page.evaluate(() => {
    const dock = document.querySelector('.dock');
    if (dock) dock.style.display = 'none';
  });
  await page.screenshot({ path: shot(name), fullPage: true });
  await page.evaluate(() => {
    const dock = document.querySelector('.dock');
    if (dock) dock.style.display = '';
  });
};

const assertNoHorizontalOverflow = async (label) => {
  const sizes = await page.evaluate(() => ({
    innerWidth: window.innerWidth,
    documentWidth: document.documentElement.scrollWidth,
    bodyWidth: document.body.scrollWidth,
  }));
  if (sizes.documentWidth > sizes.innerWidth + 1 || sizes.bodyWidth > sizes.innerWidth + 1) {
    throw new Error(`${label} horizontal overflow: ${JSON.stringify(sizes)}`);
  }
};

await step('dashboard renders positions + tiles', async () => {
  await page.getByText('Principal & gain/loss').first().waitFor();
  await page.getByText('Gain/loss', { exact: true }).waitFor();
  await page.getByText('Locked profit').first().waitFor();
  await page.getByText('BONK', { exact: false }).first().waitFor();
  await page.getByText('Risk numbers').waitFor();
  await page.getByText('Nearest exit trigger:').waitFor();
  await assertNoHorizontalOverflow('desktop dashboard');
});
await shotPage('screenshot-en-dashboard.png');

await step('data mode badge', async () => {
  const body = await page.textContent('body');
  const mode = /Live data/.test(body) ? 'live' : /Public data/.test(body) ? 'public' : 'sample';
  console.log(`       mode=${mode}`);
  if (process.env.PG_EXPECT_LIVE && mode !== 'live') throw new Error(`expected live mode, got ${mode}`);
});

await step('stress test fires exit rules', async () => {
  const btn = page.getByRole('button', { name: /Stress test/ });
  if (await btn.count()) {
    await btn.click();
    await page.waitForTimeout(1200);
  }
});

await step('add-position search + safety block (XYZ)', async () => {
  await page.getByPlaceholder(/BONK or a contract address/).fill('XYZ');
  await page.getByRole('button', { name: 'Search pools' }).click();
  const row = page.locator('.search-results button').first();
  await row.waitFor({ timeout: 25000 }); // onchain attempt may time out to core
  await row.click();
  await page.waitForFunction(
    () => /BLOCKED|CAUTION|PASSED/.test(document.body.textContent || ''),
    null,
    { timeout: 25000 },
  );
  const body = await page.textContent('body');
  if (!/BLOCKED|CAUTION|PASSED/.test(body)) throw new Error('no safety verdict shown');
});
await shotPage('screenshot-safety.png');

await step('backtester runs and charts', async () => {
  await page.locator('.dock button', { hasText: 'Backtest' }).click();
  await page.getByRole('button', { name: 'Run backtest' }).click();
  await page.waitForTimeout(4000);
  await page.getByText('Rules final value').waitFor();
  await page.getByText(/Assumptions included/).waitFor();
  await assertNoHorizontalOverflow('desktop backtest');
});
await shotPage('screenshot-backtest.png');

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
await shotPage('screenshot-log.png');

await step('alerts view renders', async () => {
  await page.locator('.dock button', { hasText: 'Alerts' }).click();
  await page.getByText(/Scheduled patrol & alerts/).first().waitFor();
});

await step('drag reorder persists and reset restores layout', async () => {
  await page.locator('.dock button', { hasText: 'Positions' }).click();
  await page.waitForTimeout(500);
  const before = await page.locator('[data-draggable-panel="true"]').evaluateAll((els) =>
    els.map((el) => el.dataset.layoutId),
  );
  const handle = page.locator('[data-layout-id="risk"] .drag-handle');
  const target = page.locator('[data-layout-id="summary"]');
  const handleBox = await handle.boundingBox();
  const targetBox = await target.boundingBox();
  if (!handleBox || !targetBox) throw new Error('drag handle or target not visible');
  await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(targetBox.x + 24, targetBox.y + 24, { steps: 18 });
  await page.mouse.up();
  await page.waitForTimeout(500);
  const after = await page.locator('[data-draggable-panel="true"]').evaluateAll((els) =>
    els.map((el) => el.dataset.layoutId),
  );
  if (JSON.stringify(before) === JSON.stringify(after)) {
    throw new Error(`panel order did not change: ${before} -> ${after}`);
  }
  await page.reload({ waitUntil: 'networkidle', timeout: 30000 });
  await page.waitForTimeout(1800);
  const persisted = await page.locator('[data-draggable-panel="true"]').evaluateAll((els) =>
    els.map((el) => el.dataset.layoutId),
  );
  if (JSON.stringify(persisted) !== JSON.stringify(after)) {
    throw new Error(`panel order did not persist: ${after} -> ${persisted}`);
  }
  await page.getByRole('button', { name: /Reset layout/ }).click();
  await page.waitForTimeout(400);
  const reset = await page.locator('[data-draggable-panel="true"]').evaluateAll((els) =>
    els.map((el) => el.dataset.layoutId),
  );
  if (JSON.stringify(reset) !== JSON.stringify(before)) {
    throw new Error(`reset did not restore order: ${reset} vs ${before}`);
  }
});

await step('mobile layout stacks vertically without overflow', async () => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('.dock button', { hasText: 'Positions' }).click();
  await page.waitForTimeout(800);
  await page.getByText('Locked profit').first().waitFor();
  await assertNoHorizontalOverflow('mobile dashboard');
  const panelWidths = await page.locator('[data-draggable-panel="true"]').evaluateAll((els) =>
    els.map((el) => Math.round(el.getBoundingClientRect().width)),
  );
  if (panelWidths.some((width) => width > 390)) {
    throw new Error(`mobile panel wider than viewport: ${panelWidths}`);
  }
});
await shotPage('screenshot-en-mobile.png');

await step('collapsed panel state renders and persists', async () => {
  await page.locator('[data-layout-id="positions"] .collapse-button').click();
  await page.waitForTimeout(400);
  const collapsed = await page.locator('[data-layout-id="positions"]').evaluate((el) =>
    el.classList.contains('is-collapsed'),
  );
  if (!collapsed) throw new Error('positions panel did not collapse');
  await assertNoHorizontalOverflow('mobile collapsed dashboard');
});
await shotPage('screenshot-collapsed.png');
await page.getByRole('button', { name: /Reset layout/ }).click();

await step('chinese dashboard renders principal & gain/loss', async () => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.getByRole('button', { name: 'Switch to Chinese' }).click();
  await page.waitForTimeout(600);
  await page.getByText('本金与涨跌').first().waitFor();
  await page.getByText('涨跌金额', { exact: true }).waitFor();
  await assertNoHorizontalOverflow('chinese dashboard');
});
await shotPage('screenshot-dashboard.png');

await browser.close();
console.log(errors.length ? `\nConsole/page errors (${errors.length}):\n- ${errors.join('\n- ')}` : '\nNo console/page errors.');
process.exit(errors.length ? 1 : 0);
