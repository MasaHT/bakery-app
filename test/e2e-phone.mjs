/**
 * Phone-size end-to-end tests against the real app screens (not a demo page).
 * Local fakes only — never hits live Apps Script or live fast-save.
 */
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import {
  createScriptFake,
  createFastFake,
  closeServer,
  expenseInvalidRowsResult,
  tabMissingResult,
  expenseEditConflictResult
} from './fakes.mjs';
import { resolveShotDir } from './shot-dir.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const outDir = resolveShotDir();
const PIN = '123456';
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.json': 'application/json',
  '.txt': 'text/plain; charset=utf-8'
};

let scriptFake;
let fastFake;
let scriptUrl;
let fastUrl;
let appUrl;
let appServer;
let browser;
let page;
let swOverride = null; // optional string body for /sw.js

function serveApp() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    let rel = decodeURIComponent(url.pathname);
    if (rel === '/') rel = '/index.html';
    if (rel === '/sw.js' && typeof swOverride === 'string') {
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(swOverride);
    }
    const file = path.join(root, rel.replace(/^\//, ''));
    if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404);
      return res.end('missing');
    }
    const ext = path.extname(file);
    res.writeHead(200, { 'Content-Type': TYPES[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, url: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

async function wireFastSave() {
  await page.evaluate(async ({ fastUrl, scriptUrl }) => {
    const config = await import('./config.js');
    config.setUseFastSave(true);
    const api = await import('./api.js');
    api.setTestWriteTargets({ fastUrl, scriptUrl, useFastSave: true });
    api.setPin('123456');
  }, { fastUrl, scriptUrl });
}

async function passWhoAndPin() {
  // Who / PIN may already be set after a reload that kept localStorage.
  const whoOpen = await page.locator('#who-modal').isVisible().catch(() => false);
  if (whoOpen) {
    await page.click('[data-who-pick="Pascal"]');
  }
  const pinOpen = await page.locator('#pin-modal').isVisible().catch(() => false);
  if (pinOpen) {
    await page.fill('#pin-input', PIN);
    await page.click('#pin-save-btn');
    await page.locator('#pin-modal').waitFor({ state: 'hidden', timeout: 5000 });
  }
  const stillNeedPin = await page.evaluate(() => {
    try { return !/^\d{6}$/.test(localStorage.getItem('bakery.pin') || ''); } catch (e) { return true; }
  });
  if (stillNeedPin) {
    await page.click('#pin-change-btn');
    await page.locator('#pin-modal').waitFor({ state: 'visible', timeout: 5000 });
    await page.fill('#pin-input', PIN);
    await page.click('#pin-save-btn');
    await page.locator('#pin-modal').waitFor({ state: 'hidden', timeout: 5000 });
  }
}

async function openExpenses() {
  await page.click('#tab-expenses');
  await page.locator('#panel-expenses').waitFor({ state: 'visible', timeout: 8000 });
  await page.locator('#exp-save-btn').waitFor({ state: 'visible', timeout: 8000 });
}

async function fillOneExpense() {
  const row = page.locator('#exp-rows .expense-row').first();
  await row.locator('[data-expense="category"]').selectOption('Fuel');
  await row.locator('[data-expense="amount"]').fill('1500');
  await row.locator('[data-expense="shop"]').selectOption('Town');
  await row.locator('[data-expense="use"]').selectOption('Bakery');
}

async function waitOutbox(pred, timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const items = await page.evaluate(async () => {
      const o = await import('./outbox.js');
      return o.allItems();
    });
    if (pred(items)) return items;
    await page.evaluate(async () => {
      const o = await import('./outbox.js');
      await o.flushOutbox({ force: true });
    });
    await page.waitForTimeout(50);
  }
  throw new Error('waitOutbox timeout');
}

async function shot(name) {
  fs.mkdirSync(outDir, { recursive: true });
  await page.screenshot({ path: path.join(outDir, name), fullPage: true });
}

before(async () => {
  scriptFake = createScriptFake({ pin: PIN });
  fastFake = createFastFake({ pin: PIN, autoSyncMs: 80 });
  scriptUrl = await scriptFake.listen();
  fastUrl = await fastFake.listen();
  const app = await serveApp();
  appServer = app.server;
  appUrl = app.url;
  browser = await chromium.launch({ headless: true });
});

after(async () => {
  if (browser) await browser.close();
  if (appServer) await new Promise((r) => appServer.close(r));
  await closeServer(scriptFake.server);
  await closeServer(fastFake.server);
});

beforeEach(async () => {
  swOverride = null;
  fastFake.state.entries.clear();
  fastFake.state.calls.length = 0;
  fastFake.state.statusCalls.length = 0;
  fastFake.state.autoSyncMs = 80;
  fastFake.state.forceSync = null;
  fastFake.state.forceReason = null;
  fastFake.state.forceResult = null;
  fastFake.state.omitResult = false;
  fastFake.state.dropReply = false;
  fastFake.state.lockedUntil = 0;
  fastFake.state.fails = 0;
  if (page) await page.close().catch(() => {});
  page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true
  });
  await page.goto(`${appUrl}/?mock=1`, { waitUntil: 'networkidle' });
  await page.evaluate(() => {
    localStorage.clear();
    sessionStorage.clear();
  });
  await page.reload({ waitUntil: 'networkidle' });
  await passWhoAndPin();
  await wireFastSave();
});

describe('E2E phone screens (fast-save)', () => {
  it('expenses: save → Saved → synced', async () => {
    await openExpenses();
    await fillOneExpense();
    await page.click('#exp-save-btn');
    await waitOutbox((items) => items.some((x) => x.state === 'accepted' || x.state === 'landed'));
    await page.waitForSelector('.outbox-item.st-accepted, .outbox-item.st-landed', { timeout: 5000 });
    await shot('e2e_phone_saved.png');
    await waitOutbox((items) => items.some((x) => x.state === 'landed'));
    await page.waitForSelector('.outbox-item.st-landed', { timeout: 5000 });
    await shot('e2e_phone_synced.png');
    assert.ok(fastFake.state.calls.some((c) => c.action === 'saveExpense'));
    assert.ok(fastFake.state.statusCalls.length >= 1);
  });

  it('expense edit queues through fast-save (not callApi)', async () => {
    await openExpenses();
    const date = await page.locator('#exp-date').inputValue();
    // Seed the practice sheet (fast-save does not write the mock ledger).
    await page.evaluate(async ({ date }) => {
      const mock = await import('./mock.js');
      const sheet = mock.practiceSheet();
      const label = 'Bakery: Fuel';
      const amt = 1500;
      sheet.expenses[date] = [{
        shop: 'Town',
        row: 18,
        labelCell: 'T18',
        amountCell: 'Tamt18',
        label,
        amount: amt,
        category: 'Fuel',
        name: '',
        use: 'Bakery',
        tagged: true,
        editable: true,
        sig: JSON.stringify([label, amt, '', ''])
      }];
    }, { date });

    await page.click('#exp-edit-btn');
    await page.locator('#exp-edit-panel:not([hidden])').waitFor({ state: 'visible', timeout: 8000 });
    const amt = page.locator('#exp-edit-rows input[data-edit="amount"]').first();
    await amt.waitFor({ state: 'visible', timeout: 8000 });
    await amt.fill('1750');
    await page.fill('#exp-edit-who', 'Pascal');
    await page.click('#exp-edit-next'); // Review
    await page.click('#exp-edit-next'); // Confirm & overwrite → queues
    await waitOutbox((list) => list.some((x) => x.action === 'saveExpenseEdit' && (x.state === 'accepted' || x.state === 'landed')));
    assert.ok(fastFake.state.calls.some((c) => c.action === 'saveExpenseEdit'));
    assert.equal(scriptFake.state.calls.filter((c) => c.action === 'saveExpenseEdit').length, 0);
    await waitOutbox((list) => list.some((x) => x.action === 'saveExpenseEdit' && x.state === 'landed'));
    assert.match(await page.locator('#exp-status').innerText(), /Saved .+ change|change\(s\) for|Reached the sheet/i);
    await shot('e2e_expense_edit_saved.png');
  });

  it('lost reply while online does not show No internet banner', async () => {
    fastFake.state.autoSyncMs = -1;
    fastFake.state.dropReply = true;
    await openExpenses();
    await fillOneExpense();
    await page.evaluate(() => { globalThis.__testOnline = true; });
    await page.click('#exp-save-btn');
    await page.waitForTimeout(200);
    await page.evaluate(async () => {
      const o = await import('./outbox.js');
      await o.flushOutbox({ force: true });
    });
    await page.waitForTimeout(100);
    const bannerHidden = await page.locator('#offline-banner').evaluate((el) => el.hidden);
    assert.equal(bannerHidden, true, 'No internet banner must stay hidden while online after a lost reply');
    fastFake.state.dropReply = false;
  });

  it('expenses: refused → Fix and resend → synced', async () => {
    fastFake.state.autoSyncMs = -1;
    await openExpenses();
    await fillOneExpense();
    await page.click('#exp-save-btn');
    const items = await waitOutbox((list) => list.some((x) => x.state === 'accepted'));
    const id = items.find((x) => x.state === 'accepted').id;
    const row = fastFake.state.entries.get(id);
    row.sync = 'refused';
    row.reason = 'invalid_expense_rows';
    row.result = expenseInvalidRowsResult('1 (positive amount)');
    await waitOutbox((list) => list.some((x) => x.id === id && x.state === 'rejected'));
    await page.waitForSelector('.outbox-item.st-rejected', { timeout: 5000 });
    // One latest state: red only — green status box must be gone.
    assert.equal(await page.locator('#exp-status').evaluate((el) => getComputedStyle(el).display), 'none');
    assert.ok(await page.locator('#exp-err.show').count());
    assert.match(await page.locator('#exp-err').innerText(), /Did not save|Fix and resend/i);
    await shot('e2e_phone_refused.png');
    assert.match(
      await page.locator('.outbox-item.st-rejected').innerText(),
      /Invalid expense rows|Did not save/
    );
    await page.click(`[data-ob-fix="${id}"]`);
    await page.waitForSelector('#panel-expenses:not([hidden])', { timeout: 5000 });
    // Fix and resend loads rows; save again with a new id after server accepts.
    fastFake.state.autoSyncMs = 40;
    await page.locator('#exp-rows .expense-row').first().locator('[data-expense="amount"]').fill('1600');
    await page.click('#exp-save-btn');
    await waitOutbox((list) => list.some((x) => x.state === 'landed' && x.action === 'saveExpense'));
    await shot('e2e_phone_fix_resend_synced.png');
  });

  it('needs_check shows Ask Masa once and does not auto-resend', async () => {
    fastFake.state.forceSync = 'needs_check';
    fastFake.state.forceReason = 'needs_check';
    await openExpenses();
    await fillOneExpense();
    const before = fastFake.state.calls.length;
    await page.click('#exp-save-btn');
    await waitOutbox((list) => list.some((x) => x.state === 'needs_check'));
    await page.waitForSelector('.outbox-item.st-needs_check', { timeout: 5000 });
    const line = await page.locator('.outbox-item.st-needs_check').innerText();
    assert.equal((line.match(/Ask Masa/g) || []).length, 1);
    assert.equal(await page.locator('#exp-status').evaluate((el) => getComputedStyle(el).display), 'none');
    assert.match(await page.locator('#exp-err.show').innerText(), /Ask Masa to check/);
    assert.equal(((await page.locator('#exp-err').innerText()).match(/Ask Masa/g) || []).length, 1);
    await shot('e2e_phone_needs_check.png');
    const calls = fastFake.state.calls.length;
    await page.waitForTimeout(200);
    await page.evaluate(async () => {
      const o = await import('./outbox.js');
      await o.flushOutbox({ force: true });
    });
    assert.equal(fastFake.state.calls.length, calls);
    assert.ok(calls > before);
  });

  it('offline then online sends the save', async () => {
    await openExpenses();
    await fillOneExpense();
    await page.evaluate(() => { globalThis.__testOnline = false; });
    await page.click('#exp-save-btn');
    await waitOutbox((list) => list.some((x) => x.state === 'waiting'));
    assert.equal(fastFake.state.calls.length, 0);
    await shot('e2e_phone_offline_waiting.png');
    await page.evaluate(() => { globalThis.__testOnline = true; });
    await page.evaluate(async () => {
      const o = await import('./outbox.js');
      await o.flushOutbox({ force: true });
    });
    await waitOutbox((list) => list.some((x) => x.state === 'accepted' || x.state === 'landed'));
    assert.ok(fastFake.state.calls.length >= 1);
  });

  it('reload mid-save keeps following (accepted → synced)', async () => {
    fastFake.state.autoSyncMs = -1;
    await openExpenses();
    await fillOneExpense();
    await page.click('#exp-save-btn');
    const items = await waitOutbox((list) => list.some((x) => x.state === 'accepted'));
    const id = items.find((x) => x.state === 'accepted').id;
    await page.reload({ waitUntil: 'networkidle' });
    await passWhoAndPin();
    await wireFastSave();
    // Still accepted in storage
    const afterReload = await page.evaluate(async () => {
      const o = await import('./outbox.js');
      return o.allItems();
    });
    assert.ok(afterReload.some((x) => x.id === id && x.state === 'accepted'));
    fastFake.finishRow(id);
    await page.evaluate(async () => {
      const o = await import('./outbox.js');
      o.startOutbox();
      await o.flushOutbox({ force: true });
    });
    await waitOutbox((list) => list.some((x) => x.id === id && x.state === 'landed') || !list.some((x) => x.id === id));
    await shot('e2e_phone_reload_mid_save.png');
  });

  it('OK on Saved hides the row but later refusal still shows', async () => {
    fastFake.state.autoSyncMs = -1;
    await openExpenses();
    await fillOneExpense();
    await page.click('#exp-save-btn');
    const items = await waitOutbox((list) => list.some((x) => x.state === 'accepted'));
    const id = items.find((x) => x.state === 'accepted').id;
    await page.click(`[data-ob-ok="${id}"]`);
    await page.waitForTimeout(100);
    assert.equal(await page.locator(`.outbox-item`).count(), 0);
    const row = fastFake.state.entries.get(id);
    row.sync = 'refused';
    row.reason = 'invalid_expense_rows';
    row.result = expenseInvalidRowsResult('1 (positive amount)');
    await page.evaluate(async () => {
      const o = await import('./outbox.js');
      await o.flushOutbox({ force: true });
    });
    await waitOutbox((list) => list.some((x) => x.id === id && x.state === 'rejected'));
    await page.waitForSelector('.outbox-item.st-rejected', { timeout: 5000 });
    await shot('e2e_phone_ok_then_refused.png');
  });

  it('SW cache bump: waiting save still sends after update', async () => {
    const realSw = fs.readFileSync(path.join(root, 'sw.js'), 'utf8');
    const oldSw = realSw.replace(/jumlop-bakery-shell-v30/g, 'jumlop-bakery-shell-v29-e2e');
    swOverride = oldSw;

    await page.goto(`${appUrl}/?mock=1`, { waitUntil: 'networkidle' });
    await page.evaluate(() => {
      localStorage.clear();
      sessionStorage.clear();
    });
    await wireFastSave(); // before reload so boot sees targets
    await page.reload({ waitUntil: 'networkidle' });
    await passWhoAndPin();
    await wireFastSave();

    // Put a waiting save while "old" SW is active, offline so it stays waiting.
    await page.evaluate(() => { globalThis.__testOnline = false; });
    await openExpenses();
    await fillOneExpense();
    await page.click('#exp-save-btn');
    await waitOutbox((list) => list.some((x) => x.state === 'waiting' && x.route === 'fast'));

    // Flip to new SW body and trigger update; sessionStorage keeps fast-save targets.
    swOverride = realSw;
    await page.evaluate(async () => {
      const reg = await navigator.serviceWorker.getRegistration();
      if (reg) await reg.update();
    });
    await page.waitForTimeout(400);
    await page.reload({ waitUntil: 'networkidle' });
    await passWhoAndPin();
    // Targets restored from sessionStorage on module load; reinforce and go online.
    await wireFastSave();
    await page.evaluate(() => { globalThis.__testOnline = true; });
    await page.evaluate(async () => {
      const o = await import('./outbox.js');
      await o.flushOutbox({ force: true });
    });
    await waitOutbox((list) => list.some((x) => x.state === 'accepted' || x.state === 'landed'), 10000);
    await shot('e2e_phone_sw_upgrade_waiting_save.png');
    assert.ok(fastFake.state.calls.some((c) => c.action === 'saveExpense'));
  });
});

describe('E2E per-phone pilot and January dates', () => {
  async function wirePilotOnly() {
    await page.evaluate(async ({ fastUrl, scriptUrl }) => {
      const config = await import('./config.js');
      config.setUseFastSave(false);
      config.setAllowFastSavePilot(true);
      const api = await import('./api.js');
      api.setTestWriteTargets({ fastUrl, scriptUrl, useFastSave: false });
      api.setPin('123456');
    }, { fastUrl, scriptUrl });
  }

  it('?fast=1 turns pilot on, strips the param, shows the sign, and remembers after reopen', async () => {
    await page.goto(`${appUrl}/?mock=1&fast=1`, { waitUntil: 'networkidle' });
    await passWhoAndPin();
    await wirePilotOnly();
    const url = page.url();
    assert.equal(new URL(url).searchParams.has('fast'), false);
    assert.equal(await page.locator('#pilot-sign').isVisible(), true);
    assert.match(await page.locator('#pilot-sign').innerText(), /Fast save on/);
    const stored = await page.evaluate(() => localStorage.getItem('bakery.fastSave.pilot'));
    assert.equal(stored, '1');
    const route = await page.evaluate(async () => {
      const o = await import('./outbox.js');
      return o.currentRoute();
    });
    assert.equal(route, 'fast');
    await shot('e2e_phone_pilot_sign.png');

    await page.reload({ waitUntil: 'networkidle' });
    await passWhoAndPin();
    await wirePilotOnly();
    assert.equal(await page.locator('#pilot-sign').isVisible(), true);
    assert.equal(await page.evaluate(() => localStorage.getItem('bakery.fastSave.pilot')), '1');
  });

  it('?fast=0 turns pilot off and hides the sign', async () => {
    await page.evaluate(() => localStorage.setItem('bakery.fastSave.pilot', '1'));
    await page.goto(`${appUrl}/?mock=1&fast=0`, { waitUntil: 'networkidle' });
    await passWhoAndPin();
    await wirePilotOnly();
    assert.equal(new URL(page.url()).searchParams.has('fast'), false);
    assert.equal(await page.locator('#pilot-sign').isVisible(), false);
    assert.equal(await page.evaluate(() => localStorage.getItem('bakery.fastSave.pilot')), null);
    const route = await page.evaluate(async () => {
      const o = await import('./outbox.js');
      return o.currentRoute();
    });
    assert.equal(route, 'script');
  });

  it('phones without the pilot see no sign when USE_FAST_SAVE is off', async () => {
    await page.goto(`${appUrl}/?mock=1`, { waitUntil: 'networkidle' });
    await page.evaluate(() => {
      localStorage.clear();
      sessionStorage.clear();
    });
    await page.reload({ waitUntil: 'networkidle' });
    await passWhoAndPin();
    await wirePilotOnly();
    assert.equal(await page.locator('#pilot-sign').isVisible(), false);
  });

  it('production and dispatch date inputs allow through 2027-01-31', async () => {
    await page.click('#tab-production');
    await page.locator('#panel-production').waitFor({ state: 'visible', timeout: 8000 });
    assert.equal(await page.locator('#pr-date').getAttribute('max'), '2027-01-31');
    assert.equal(await page.locator('#pr-date').getAttribute('min'), '2026-11-07');
    await page.fill('#pr-date', '2027-01-31');
    assert.equal(await page.locator('#pr-date').inputValue(), '2027-01-31');

    await page.click('#tab-dispatch');
    await page.locator('#panel-dispatch').waitFor({ state: 'visible', timeout: 8000 });
    assert.equal(await page.locator('#dp-date').getAttribute('max'), '2027-01-31');
    assert.equal(await page.locator('#dp-date').getAttribute('min'), '2026-11-17');
    await page.fill('#dp-date', '2027-01-01');
    assert.equal(await page.locator('#dp-date').inputValue(), '2027-01-01');
  });
});

describe('E2E refuse wording (conflict, tab_missing, lockout)', () => {
  it('1. stale expense edit shows plain conflict message', async () => {
    await openExpenses();
    const item = await page.evaluate(async () => {
      const o = await import('./outbox.js');
      return o.queueSave({
        screen: 'expenses',
        action: 'saveExpenseEdit',
        payload: { date: '2026-12-20', rows: [{ row: 18, amount: 2000 }] },
        label: 'Expense edit 20/12/2026 (1 change(s))',
        date: '2026-12-20'
      });
    });
    await waitOutbox((list) => list.some((x) => x.id === item.id && x.state === 'accepted'));
    const id = item.id;
    const row = fastFake.state.entries.get(id);
    row.sync = 'refused';
    row.reason = 'conflict';
    row.result = expenseEditConflictResult();
    await page.evaluate(async () => {
      const o = await import('./outbox.js');
      await o.flushOutbox({ force: true });
    });
    await waitOutbox((list) => list.some((x) => x.id === id && x.state === 'rejected'));
    await page.waitForSelector('.outbox-item.st-rejected', { timeout: 5000 });
    // Own screen shows full refusal under Save; switch tab so the bar also shows it.
    await page.click('#tab-wholesale');
    const bar = await page.locator('.outbox-item.st-rejected .ob-msg').innerText();
    assert.match(bar, /Someone else changed these expenses/);
    assert.doesNotMatch(bar, /\bconflict\b/i);
    assert.doesNotMatch(bar, /BB88/);
    await shot('e2e_phone_conflict_reopen.png');
  });

  it('2. tab_missing shows month-not-ready, not already in the sheet', async () => {
    await page.click('#tab-production');
    await page.locator('#panel-production').waitFor({ state: 'visible', timeout: 8000 });
    const date = await page.locator('#pr-date').inputValue();
    const item = await page.evaluate(async ({ date }) => {
      const o = await import('./outbox.js');
      return o.queueSave({
        screen: 'production',
        action: 'saveProduction',
        payload: { date, items: [{ name: 'Baguma', day: 10 }], inputs: [], replace: false },
        label: `Production ${date}`,
        date
      });
    }, { date });
    await waitOutbox((list) => list.some((x) => x.id === item.id && x.state === 'accepted'));
    const id = item.id;
    const row = fastFake.state.entries.get(id);
    row.sync = 'refused';
    row.reason = 'tab_missing';
    row.result = tabMissingResult('JAN SALES', 'saveProduction');
    await page.evaluate(async () => {
      const o = await import('./outbox.js');
      await o.flushOutbox({ force: true });
    });
    await waitOutbox((list) => list.some((x) => x.id === id && x.state === 'rejected'));
    await page.waitForFunction(() => {
      const err = document.querySelector('#pr-save-err');
      return err && /month is not ready|Tell Masa/i.test(err.textContent || '');
    }, { timeout: 5000 });
    const err = await page.locator('#pr-save-err').innerText();
    assert.match(err, /sheet for that month is not ready/);
    assert.match(err, /Tell Masa/);
    assert.doesNotMatch(err, /already in the sheet/i);
    assert.doesNotMatch(err, /tab_missing|JAN SALES/);
    await shot('e2e_phone_tab_missing.png');
  });

  it('3. PIN lockout shows Wait 10 min and keeps the save waiting', async () => {
    // Same body as live server after 5 wrong PINs: 429 + { error: 'locked', retry_after_s: 600 }.
    fastFake.state.lockedUntil = Date.now() + 10 * 60 * 1000;
    fastFake.state.fails = 0;
    await openExpenses();
    await fillOneExpense();
    await page.click('#exp-save-btn');
    await waitOutbox((list) => list.some((x) => x.state === 'waiting' && /Wrong PIN too many times/.test(x.message || '')));
    await page.waitForSelector('#outbox-bar .ob-msg, #exp-err.show', { timeout: 5000 });
    const bar = await page.locator('#outbox-bar').innerText();
    assert.match(bar, /Wrong PIN too many times\. Wait 10 min\./);
    const items = await page.evaluate(async () => {
      const o = await import('./outbox.js');
      return o.allItems();
    });
    assert.ok(items.some((x) => x.state === 'waiting' && /Wait 10 min/.test(x.message || '')));
    assert.equal(fastFake.state.calls.filter((c) => c.action === 'saveExpense').length >= 1, true);
    await shot('e2e_phone_pin_lockout.png');
  });
});
