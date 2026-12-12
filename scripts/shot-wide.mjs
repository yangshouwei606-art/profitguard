// Screenshot dashboard at wide desktop viewport, zh + en, viewport-height (not full page).
import { chromium } from 'playwright-core';

const BASE = process.env.PG_URL || 'http://localhost:4173';
const EXE =
  process.env.PG_CHROME ||
  `${process.env.HOME}/.cache/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-linux64/chrome-headless-shell`;

const browser = await chromium.launch({ executablePath: EXE, args: ['--no-sandbox'] });
for (const lang of ['zh', 'en']) {
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
  await page.addInitScript((l) => localStorage.setItem('profitguard:lang', l), lang);
  await page.goto(BASE, { waitUntil: 'networkidle', timeout: 30000 });
  await page.waitForTimeout(4500);
  await page.screenshot({
    path: new URL(`../docs/check-wide-${lang}.png`, import.meta.url).pathname,
  });
  await page.screenshot({
    path: new URL(`../docs/check-full-${lang}.png`, import.meta.url).pathname,
    fullPage: true,
  });
  const dims = await page.evaluate(() => ({
    inner: window.innerWidth,
    doc: document.documentElement.scrollWidth,
    bodyH: document.body.scrollHeight,
  }));
  console.log(lang, JSON.stringify(dims));
  await page.close();
}
await browser.close();
