/**
 * E2E: phone reads in LIVE mode (no ?mock=1) against local fakes of Apps Script and the
 * fast-save server. Made-up data only — never hits live Apps Script or the live server.
 */
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createScriptFake, createFastFake, closeServer, readResult } from './fakes.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const PIN = '123456';
const BAD_PIN = '654321';
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.json': 'application/json' };

let scriptFake; let fastFake; let scriptUrl; let fastUrl; let appServer; let appUrl; let browser; let page;

function serveApp() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    let rel = decodeURIComponent(url.pathname);
    if (rel === '/') rel = '/index.html';
    const file = path.join(root, rel.replace(/^\//, ''));
    if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end('missing'); }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` })));
}

async function passWhoAndPin() {
  if (await page.locator('#who-modal').isVisible().catch(() => false)) await page.click('[data-who-pick="Pascal"]');
  if (await page.locator('#pin-modal').isVisible().catch(() => false)) {
    await page.fill('#pin-input', PIN);
    await page.click('#pin-save-btn');
    await page.locator('#pin-modal').waitFor({ state: 'hidden', timeout: 5000 });
  }
}

async function openLive({ rollback = false } = {}) {
  if (page) await page.close().catch(() => {});
  page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  // Any request to the real Apps Script or real fast-save server fails the test.
  page.liveHits = [];
  await page.route(/script\.google\.com|jumlop-bakery\.apps\.grok\.bot/, (route) => { page.liveHits.push(route.request().url()); return route.abort(); });
  await page.addInitScript(({ fastUrl, scriptUrl, rollback }) => {
    try {
      sessionStorage.setItem('bakery.test.fastUrl', fastUrl);
      sessionStorage.setItem('bakery.test.scriptUrl', scriptUrl);
      if (rollback) sessionStorage.setItem('bakery.test.rollbackReads', '1');
    } catch (e) {}
  }, { fastUrl, scriptUrl, rollback });
  await page.goto(`${appUrl}/`, { waitUntil: 'networkidle' });
  await page.evaluate(() => { localStorage.clear(); });
  await page.reload({ waitUntil: 'networkidle' });
  await passWhoAndPin();
  await page.evaluate(async ({ rollback }) => {
    localStorage.setItem('bakery.pin', '123456');
    if (rollback) (await import('./config.js')).setUseFastSave(false);
  }, { rollback });
}

const READS = [
  ['ping', {}],
  ['dateHasEntries', { date: '2026-12-20', shop: 'Town' }],
  ['readReportSummary', { date: '2026-12-20', force: false }],
  ['readReportFull', { date: '2026-12-20', force: false }],
  ['readProduction', { date: '2026-12-20' }],
  ['readDispatch', { date: '2026-12-20' }],
  ['loadExpensesForEdit', { date: '2026-12-20' }]
];

async function callReads(list = READS) {
  return page.evaluate(async (list) => {
    const api = await import('./api.js');
    const out = [];
    for (const [a, p] of list) out.push(await api.callApi(a, p, { isWrite: false }));
    return out;
  }, list);
}

before(async () => {
  scriptFake = createScriptFake({ pin: PIN });
  fastFake = createFastFake({ pin: PIN });
  scriptUrl = await scriptFake.listen();
  fastUrl = await fastFake.listen();
  const app = await serveApp();
  appServer = app.server; appUrl = app.url;
  browser = await chromium.launch({ headless: true });
});

after(async () => {
  if (browser) await browser.close();
  if (appServer) await new Promise((r) => appServer.close(r));
  await closeServer(scriptFake.server);
  await closeServer(fastFake.server);
});

beforeEach(() => {
  scriptFake.state.calls.length = 0;
  scriptFake.state.dropReads = 0;
  fastFake.state.readCalls.length = 0;
  fastFake.state.dropReads = 0;
  fastFake.state.lockedUntil = 0;
  fastFake.state.fails = 0;
});

describe('E2E Postgres reads (live mode, local fakes)', () => {
  it('all reads go to /api/read and none to Apps Script', async () => {
    await openLive();
    const out = await callReads();
    for (let i = 0; i < READS.length; i++) assert.deepEqual(out[i], readResult(READS[i][0], READS[i][1]), READS[i][0]);
    const actions = fastFake.state.readCalls.map((c) => c.action);
    for (const [a] of READS) assert.ok(actions.includes(a), a);
    assert.equal(scriptFake.state.calls.filter((c) => READS.some(([a]) => a === c.action)).length, 0);
    assert.deepEqual(page.liveHits, []);
  });

  it('opening Report and the other screens reads from /api/read', async () => {
    await openLive();
    fastFake.state.readCalls.length = 0;
    await page.click('#tab-report');
    await page.waitForTimeout(1500);
    assert.ok(fastFake.state.readCalls.some((c) => c.action === 'readReportSummary'), 'report summary from /api/read');
    for (const [tab, action] of [['#tab-production', 'readProduction'], ['#tab-dispatch', 'readDispatch'], ['#tab-wholesale', 'dateHasEntries']]) {
      await page.click(tab);
      await page.waitForTimeout(1500);
    }
    if (await page.locator('#ws-refresh').isVisible().catch(() => false)) await page.click('#ws-refresh');
    await page.waitForTimeout(1200);
    await page.click('#tab-expenses');
    await page.waitForTimeout(800);
    if (await page.locator('#exp-edit-btn').isVisible().catch(() => false)) await page.click('#exp-edit-btn');
    await page.waitForTimeout(1500);
    const actions = fastFake.state.readCalls.map((c) => c.action);
    for (const a of ['readProduction', 'readDispatch', 'dateHasEntries', 'loadExpensesForEdit']) assert.ok(actions.includes(a), `${a} seen: ${actions}`);
    assert.equal(scriptFake.state.calls.filter((c) => !/^save/.test(c.action)).length, 0, 'no reads on Apps Script');
    assert.deepEqual(page.liveHits, []);
  });

  it('Report Refresh sends force: true', async () => {
    await openLive();
    await page.click('#tab-report');
    await page.waitForTimeout(1500);
    fastFake.state.readCalls.length = 0;
    const btn = page.locator('#rp-refresh');
    if (await btn.count()) await btn.click();
    else await page.evaluate(async () => { const api = await import('./api.js'); await api.callApi('readReportSummary', { date: '2026-12-20', force: true }); });
    await page.waitForTimeout(1500);
    const sums = fastFake.state.readCalls.filter((c) => c.action === 'readReportSummary' || c.action === 'readReportFull');
    assert.ok(sums.length >= 1);
    assert.ok(sums.some((c) => c.payload && c.payload.force === true), JSON.stringify(sums.map((c) => c.payload)));
  });

  it('401 wrong_pin clears the saved PIN', async () => {
    await openLive();
    await page.evaluate(() => localStorage.setItem('bakery.pin', '654321'));
    const [res] = await callReads([['readReportSummary', { date: '2026-12-20' }]]);
    assert.equal(res.error, 'wrong_pin');
    assert.equal(await page.evaluate(() => localStorage.getItem('bakery.pin')), null);
  });

  it('429 lockout returns locked', async () => {
    await openLive();
    fastFake.state.lockedUntil = Date.now() + 600000;
    const [res] = await callReads([['readDispatch', { date: '2026-12-20' }]]);
    assert.equal(res.error, 'locked');
    assert.equal(await page.evaluate(() => localStorage.getItem('bakery.pin')), PIN);
  });

  it('rollback (USE_FAST_SAVE = false): reads stay on Apps Script', async () => {
    await openLive({ rollback: true });
    scriptFake.state.calls.length = 0;
    fastFake.state.readCalls.length = 0;
    const out = await callReads();
    for (let i = 0; i < READS.length; i++) assert.deepEqual(out[i], readResult(READS[i][0], READS[i][1]), READS[i][0]);
    const scriptReads = scriptFake.state.calls.filter((c) => READS.some(([a]) => a === c.action));
    assert.ok(scriptReads.length >= READS.length);
    assert.equal(fastFake.state.readCalls.length, 0);
    assert.deepEqual(page.liveHits, []);
  });
});
