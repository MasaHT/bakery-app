/**
 * Phone-size E2E for Wholesale, Production, Dispatch (fast-save on),
 * plus switch-off parity against the Apps Script fake (main wording).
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
  sentBackAllRefusedResult,
  productionAlreadyRecordedResult,
  productionKeptResult,
  dispatchAlreadyCountedResult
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

function serveApp() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    let rel = decodeURIComponent(url.pathname);
    if (rel === '/') rel = '/index.html';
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

async function wireScriptOnly() {
  await page.evaluate(async ({ scriptUrl }) => {
    const config = await import('./config.js');
    config.setUseFastSave(false);
    const api = await import('./api.js');
    api.setTestWriteTargets({ scriptUrl, fastUrl: '', useFastSave: false });
    api.setPin('123456');
  }, { scriptUrl });
}

async function passWhoAndPin() {
  const whoOpen = await page.locator('#who-modal').isVisible().catch(() => false);
  if (whoOpen) await page.click('[data-who-pick="Pascal"]');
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

async function waitOutbox(pred, timeoutMs = 10000) {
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

async function openWholesale(shop) {
  await page.click('#tab-wholesale');
  await page.locator('#panel-wholesale').waitFor({ state: 'visible', timeout: 8000 });
  await page.locator('#ws-shop').selectOption(shop);
  await page.waitForTimeout(200);
}

async function fillWholesaleTownLike({ delivery = true, stock = true, cash = true, handover = false } = {}) {
  if (delivery) {
    const morning = page.locator('#ws-morning-rows .row[data-product="Baguma"] input[data-kind="morning"]');
    await morning.waitFor({ state: 'visible', timeout: 5000 });
    await morning.fill('12');
  }
  if (stock) {
    const stockInp = page.locator('#ws-stock-rows .row[data-product="Baguma"] input[data-kind="stock"]');
    await stockInp.waitFor({ state: 'visible', timeout: 5000 });
    await stockInp.fill('3');
  }
  if (cash) await page.fill('#ws-cash', '50000');
  if (handover) {
    await page.click('#ws-ho-add-btn');
    const block = page.locator('.ho-block').last();
    await block.locator('.ho-giver').fill('Amina');
    await block.locator('.ho-receiver').fill('Pascal');
    await block.locator('.ho-cash').fill('0');
    await block.locator('[data-ho-qty="Baguma"]').fill('2');
  }
}

async function openProduction() {
  await page.click('#tab-production');
  await page.locator('#panel-production').waitFor({ state: 'visible', timeout: 8000 });
  await page.locator('#pr-save').waitFor({ state: 'visible', timeout: 10000 });
}

async function openDispatch() {
  await page.click('#tab-dispatch');
  await page.locator('#panel-dispatch').waitFor({ state: 'visible', timeout: 8000 });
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
  fastFake.state.entries.clear();
  fastFake.state.calls.length = 0;
  fastFake.state.statusCalls.length = 0;
  fastFake.state.autoSyncMs = 80;
  fastFake.state.forceSync = null;
  fastFake.state.forceReason = null;
  fastFake.state.forceResult = null;
  fastFake.state.omitResult = false;
  fastFake.state.dropReply = false;
  scriptFake.state.applied.clear();
  scriptFake.state.calls.length = 0;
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
});

describe('E2E Wholesale (fast-save)', () => {
  beforeEach(async () => { await wireFastSave(); });

  it('Town: delivery + stock + cash → Saved (one green state)', async () => {
    await openWholesale('Town');
    await fillWholesaleTownLike();
    await page.click('#ws-save-btn');
    await waitOutbox((items) => items.some((x) => x.screen === 'wholesale' && (x.state === 'accepted' || x.state === 'landed')));
    await page.waitForSelector('#ws-wh-summary.show, .outbox-item.st-accepted, .outbox-item.st-landed', { timeout: 5000 });
    // Waiting green box must not stay up beside the latest summary.
    const savedVisible = await page.locator('#ws-saved.show').count();
    const errVisible = await page.locator('#ws-form-err.show').count();
    assert.equal(errVisible, 0);
    assert.equal(savedVisible, 0);
    await shot('e2e_wholesale_town_saved.png');
  });

  it('Home: handover + save → landed', async () => {
    await openWholesale('Home');
    await fillWholesaleTownLike({ handover: true, stock: true, cash: false });
    await page.click('#ws-save-btn');
    await waitOutbox((items) => items.some((x) => x.screen === 'wholesale' && x.state === 'landed'));
    assert.ok(fastFake.state.calls.some((c) => c.action === 'saveEntryWithHandovers'));
  });

  it("St. John's: morning delivery → Saved", async () => {
    await openWholesale("St John's");
    const inp = page.locator('#ws-delivery-rows .row input').first();
    await inp.waitFor({ state: 'visible', timeout: 5000 });
    await inp.fill('8');
    await page.click('#ws-save-btn');
    await waitOutbox((items) => items.some((x) => x.action === 'saveStJohnEntry' && (x.state === 'accepted' || x.state === 'landed')));
    assert.ok(fastFake.state.calls.some((c) => c.action === 'saveStJohnEntry'));
  });

  it('Town: Sent back All note → Not all saved wording → Replace this day', async () => {
    fastFake.state.autoSyncMs = -1;
    await openWholesale('Town');
    await fillWholesaleTownLike({ cash: false });
    // Choose All for Sent back (Town default is None).
    await page.click('#ws-ret-card .ret-opt[data-ret="all"]');
    await page.click('#ws-save-btn');
    const items = await waitOutbox((list) => list.some((x) => x.screen === 'wholesale' && x.state === 'accepted'));
    const id = items.find((x) => x.screen === 'wholesale' && x.state === 'accepted').id;
    const row = fastFake.state.entries.get(id);
    // Real script: ok:true with sentBack skipped + Stock left note → synced, not a hard refuse.
    row.sync = 'synced';
    row.result = sentBackAllRefusedResult(['Baguma']);
    await waitOutbox((list) => list.some((x) => x.id === id && x.state === 'landed'));
    await page.waitForSelector('#ws-wh-summary.show', { timeout: 5000 });
    const summary = await page.locator('#ws-wh-summary').innerText();
    assert.match(summary, /Not all saved\. Sent back All was not saved: Stock left is already in the sheet for Baguma/);
    assert.match(summary, /Tick Replace this day and save again/);
    assert.doesNotMatch(summary, /sentBack/);
    assert.equal(await page.locator('#ws-saved.show').count(), 0);
    assert.equal(await page.locator('#ws-form-err.show').count(), 0);
    // Own screen open: bar shows label+state only (no duplicate full message).
    const barText = await page.locator('.outbox-item').first().innerText();
    assert.match(barText, /Saved|Reached the sheet/);
    assert.doesNotMatch(barText, /Stock left is already/);
    await shot('e2e_wholesale_town_refused.png');

    // Fix path for wholesale: Replace this day, then save again.
    fastFake.state.autoSyncMs = 40;
    await page.check('#ws-replace-day');
    await fillWholesaleTownLike({ cash: false });
    await page.click('#ws-ret-card .ret-opt[data-ret="all"]');
    await page.click('#ws-save-btn');
    await waitOutbox((list) => list.some((x) => x.screen === 'wholesale' && x.state === 'landed' && x.id !== id));
  });

  it('pending save stays visible when sheet is re-read', async () => {
    fastFake.state.autoSyncMs = -1;
    await openWholesale('Town');
    await fillWholesaleTownLike({ cash: false, stock: false });
    await page.click('#ws-save-btn');
    await waitOutbox((list) => list.some((x) => x.screen === 'wholesale' && x.state === 'accepted'));
    // Re-read sheet while save is stored but not in the sheet yet.
    await page.click('#ws-refresh');
    await page.waitForTimeout(400);
    // Numbers from the pending save must not look missing (yellow / on this phone, or still in summary).
    const body = await page.locator('#panel-wholesale').innerText();
    assert.ok(/on this phone|waiting to send|Saved/i.test(body) || await page.locator('.pending-tag, .is-pending-cell, #ws-wh-summary.show, .outbox-item').count() > 0);
  });
});

describe('E2E Production + Dispatch (fast-save)', () => {
  beforeEach(async () => { await wireFastSave(); });

  it('Production: save with kept numbers', async () => {
    fastFake.state.autoSyncMs = -1;
    await openProduction();
    const date = await page.locator('#pr-date').inputValue();
    const day = page.locator('#pr-rows input[data-product="Baguma"][data-shift="day"]:not([disabled])');
    await day.waitFor({ state: 'visible', timeout: 10000 });
    await day.fill('7');
    const night = page.locator('#pr-rows input[data-product="Baguma"][data-shift="night"]:not([disabled])');
    if (await night.count()) await night.fill('4');
    await page.locator('#pr-save').click();
    const items = await waitOutbox((list) => list.some((x) => x.screen === 'production' && x.state === 'accepted'));
    const id = items.find((x) => x.screen === 'production').id;
    // Sheet already held Day=300 (only cells with a number are skipped — not blanks).
    await page.evaluate(async ({ date }) => {
      const mock = await import('./mock.js');
      mock.practiceOtherPhone('production', date, { 'Baguma|day': 300 });
    }, { date });
    const row = fastFake.state.entries.get(id);
    row.sync = 'synced';
    row.result = productionKeptResult(['Baguma|night'], ['Baguma|day']);
    await waitOutbox((list) => list.some((x) => x.id === id && x.state === 'landed'));
    const msg = await page.locator('#pr-save-msg').innerText();
    assert.match(msg, /1 number not saved: Baguma Day already has 300 in the sheet \(you typed 7\)/);
    assert.doesNotMatch(msg, /AP\d+/);
    assert.equal(await page.locator('#pr-save-err.show').count(), 0);
    await shot('e2e_production_kept.png');
  });

  it('Production: refused already-recorded → one red state', async () => {
    fastFake.state.autoSyncMs = -1;
    await openProduction();
    const day = page.locator('#panel-production input[data-product][data-shift="day"]:not([disabled])').first();
    await day.waitFor({ state: 'visible', timeout: 8000 });
    await day.fill('5');
    await page.locator('#pr-save').click();
    const items = await waitOutbox((list) => list.some((x) => x.screen === 'production' && x.state === 'accepted'));
    const id = items.find((x) => x.screen === 'production').id;
    const row = fastFake.state.entries.get(id);
    row.sync = 'refused';
    row.result = productionAlreadyRecordedResult(['Baguma|day']);
    await waitOutbox((list) => list.some((x) => x.id === id && x.state === 'rejected'));
    await page.waitForSelector('#pr-save-err.show', { timeout: 5000 });
    const err = await page.locator('#pr-save-err').innerText();
    assert.match(err, /Not saved: these numbers are already in the sheet/);
    assert.match(err, /Refresh, or tick Replace this day/);
    assert.doesNotMatch(err, /Kept the sheet/);
    assert.equal(await page.locator('#pr-save-msg.show').count(), 0);
    await shot('e2e_production_refused.png');
  });

  it('Dispatch count: save → Saved; refused already counted', async () => {
    fastFake.state.autoSyncMs = -1;
    await openDispatch();
    // Fill every required count with 0/1.
    const inputs = page.locator('#dp-rows input[data-dp]:not([disabled])');
    await inputs.first().waitFor({ state: 'visible', timeout: 10000 });
    const n = await inputs.count();
    assert.ok(n > 0, 'dispatch rows visible');
    for (let i = 0; i < n; i++) await inputs.nth(i).fill(String(i === 0 ? 2 : 0));
    await page.fill('#dp-who', 'Pascal');
    await page.locator('#dp-save').click();
    const items = await waitOutbox((list) => list.some((x) => x.screen === 'dispatch' && x.state === 'accepted'));
    const id = items.find((x) => x.screen === 'dispatch').id;
    // First show saved state briefly
    await page.waitForSelector('#dp-save-msg.show, .outbox-item.st-accepted', { timeout: 5000 });
    const row = fastFake.state.entries.get(id);
    row.sync = 'refused';
    row.result = dispatchAlreadyCountedResult('Pascal');
    await waitOutbox((list) => list.some((x) => x.id === id && x.state === 'rejected'));
    await page.waitForSelector('#dp-save-err.show', { timeout: 5000 });
    assert.match(await page.locator('#dp-save-err').innerText(), /already counted/);
    assert.equal(await page.locator('#dp-save-msg.show').count(), 0);
  });

  it('Production pending overlay survives sheet re-read', async () => {
    fastFake.state.autoSyncMs = -1;
    await openProduction();
    const day = page.locator('#panel-production input[data-product][data-shift="day"]:not([disabled])').first();
    await day.waitFor({ state: 'visible', timeout: 8000 });
    await day.fill('9');
    await page.locator('#pr-save').click();
    await waitOutbox((list) => list.some((x) => x.screen === 'production' && x.state === 'accepted'));
    await page.click('#pr-refresh');
    await page.waitForTimeout(400);
    // Either yellow pending cells or an on-this-phone tag.
    const pending = await page.locator('#panel-production .is-pending-cell, #panel-production .pending-tag').count();
    const outbox = await page.locator('.outbox-item').count();
    assert.ok(pending > 0 || outbox > 0, 'pending save still visible after re-read');
  });
});

describe('E2E bar message when screen closed (item 8)', () => {
  beforeEach(async () => { await wireFastSave(); });

  it('refusal message stays in the bar when that screen is not open', async () => {
    fastFake.state.forceSync = 'refused';
    fastFake.state.forceResult = productionAlreadyRecordedResult(['Baguma|day']);
    await openProduction();
    const day = page.locator('#pr-rows input[data-product][data-shift="day"]:not([disabled])').first();
    await day.waitFor({ state: 'visible', timeout: 8000 });
    await day.fill('5');
    await page.locator('#pr-save').click();
    await waitOutbox((list) => list.some((x) => x.screen === 'production' && x.state === 'rejected'));
    // Leave Production so the full message must be readable from the Saves bar.
    await page.click('#tab-wholesale');
    await page.locator('#panel-wholesale').waitFor({ state: 'visible', timeout: 5000 });
    const bar = await page.locator('.outbox-item.st-rejected').innerText();
    assert.match(bar, /Not saved: these numbers are already in the sheet/);
    await shot('e2e_bar_message_other_tab.png');
  });
});

describe('E2E switch off (Apps Script fake, main parity)', () => {
  beforeEach(async () => { await wireScriptOnly(); });

  it('Expenses: waiting → Reached the sheet (main wording)', async () => {
    await page.click('#tab-expenses');
    await page.locator('#panel-expenses').waitFor({ state: 'visible', timeout: 8000 });
    const row = page.locator('#exp-rows .expense-row').first();
    await row.locator('[data-expense="category"]').selectOption('Fuel');
    await row.locator('[data-expense="amount"]').fill('1500');
    await row.locator('[data-expense="shop"]').selectOption('Town');
    await row.locator('[data-expense="use"]').selectOption('Bakery');
    await page.click('#exp-save-btn');
    await waitOutbox((items) => items.some((x) => x.state === 'landed' && x.route === 'script'));
    const status = await page.locator('#exp-status').innerText();
    assert.match(status, /Reached the sheet|expense row/i);
    assert.equal(await page.locator('#exp-err.show').count(), 0);
    assert.ok(scriptFake.state.calls.some((c) => c.action === 'saveExpense'));
    assert.equal(fastFake.state.calls.length, 0);
  });

  it('Wholesale Town: script path lands with main waiting/reached wording', async () => {
    await openWholesale('Town');
    await fillWholesaleTownLike({ cash: true });
    // Hold online off briefly so we can assert main waiting wording before the sheet answers.
    await page.evaluate(() => { globalThis.__testOnline = false; });
    await page.click('#ws-save-btn');
    const waiting = await page.locator('#ws-saved').innerText();
    assert.match(waiting, /waiting to reach the sheet/i);
    assert.doesNotMatch(waiting, /waiting to send$/i);
    await page.evaluate(() => { globalThis.__testOnline = true; });
    await waitOutbox((items) => items.some((x) => x.screen === 'wholesale' && x.state === 'landed' && x.route === 'script'));
    const summary = await page.locator('#ws-wh-summary').innerText();
    assert.match(summary, /Reached the sheet|item\(s\) saved/i);
    assert.equal(await page.locator('#ws-saved.show').count(), 0);
    assert.equal(fastFake.state.calls.length, 0);
  });

  it('Production: script path lands', async () => {
    await openProduction();
    const day = page.locator('#panel-production input[data-product][data-shift="day"]:not([disabled])').first();
    await day.waitFor({ state: 'visible', timeout: 8000 });
    await day.fill('3');
    await page.evaluate(() => { globalThis.__testOnline = false; });
    await page.locator('#pr-save').click();
    const waiting = await page.locator('#pr-save-msg').innerText();
    assert.match(waiting, /waiting to reach the sheet/i);
    await page.evaluate(() => { globalThis.__testOnline = true; });
    await waitOutbox((items) => items.some((x) => x.screen === 'production' && x.state === 'landed' && x.route === 'script'));
    assert.match(await page.locator('#pr-save-msg').innerText(), /Reached the sheet/i);
    assert.equal(fastFake.state.calls.length, 0);
  });

  it('Dispatch: script path lands', async () => {
    await openDispatch();
    const inputs = page.locator('#dp-rows input[data-dp]:not([disabled])');
    await inputs.first().waitFor({ state: 'visible', timeout: 10000 });
    const n = await inputs.count();
    for (let i = 0; i < n; i++) await inputs.nth(i).fill('0');
    await page.fill('#dp-who', 'Pascal');
    await page.locator('#dp-save').click();
    await waitOutbox((items) => items.some((x) => x.screen === 'dispatch' && x.state === 'landed' && x.route === 'script'));
    assert.equal(fastFake.state.calls.length, 0);
  });

  it('Production/Dispatch date max is 2027-01-31 (Dec 31 / Jan 1 / Jan 31 in range)', async () => {
    await openProduction();
    assert.equal(await page.locator('#pr-date').getAttribute('max'), '2027-01-31');
    for (const d of ['2026-12-31', '2027-01-01', '2027-01-31']) {
      await page.fill('#pr-date', d);
      assert.equal(await page.locator('#pr-date').inputValue(), d);
    }
    await openDispatch();
    assert.equal(await page.locator('#dp-date').getAttribute('max'), '2027-01-31');
    for (const d of ['2026-12-31', '2027-01-01', '2027-01-31']) {
      await page.fill('#dp-date', d);
      assert.equal(await page.locator('#dp-date').inputValue(), d);
    }
  });
});
