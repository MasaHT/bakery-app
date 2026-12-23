/**
 * Automated tests against local fakes of Apps Script and the fast-save server.
 * Does not call live URLs. Uses made-up data only.
 */
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { installHarness, setOnline, waitFor, samplePayloads } from './harness.mjs';
import {
  createScriptFake,
  createFastFake,
  closeServer,
  readResult,
  sentBackAllRefusedResult,
  expenseInvalidRowsResult,
  productionAlreadyRecordedResult,
  dispatchAlreadyCountedResult,
  tabMissingResult,
  expenseEditConflictResult
} from './fakes.mjs';

installHarness();

import {
  setUseFastSave,
  setAllowFastSavePilot,
  setFastSavePilot,
  isFastSavePilotOn,
  isFastSaveActive,
  applyPilotKillSwitch,
  PRODUCTION_MIN_DATE,
  PRODUCTION_MAX_DATE,
  DISPATCH_MIN_DATE,
  DISPATCH_MAX_DATE
} from '../config.js';
import { runMock } from '../mock.js';
import {
  setPin,
  clearPin,
  getPin,
  callApi,
  setTestWriteTargets,
  clearTestWriteTargets
} from '../api.js';
import {
  queueSave,
  flushOutbox,
  allItems,
  visibleItems,
  getItem,
  dismiss,
  retry,
  reasonText,
  statusLine,
  stateLabel,
  currentRoute,
  outboxHeading,
  blockedByEarlier,
  pollDelay,
  LOCKOUT_MESSAGE,
  staffSafeText,
  EXPENSE_EDIT_CONFLICT_MESSAGE,
  EXPENSE_EDIT_UNSURE_MESSAGE,
  DISPATCH_LAYOUT_MESSAGE,
  expenseEditConflictsMatchRequest
} from '../outbox.js';

const PIN = '123456';
const BAD_PIN = '654321';
const ACTIONS = [
  'saveEntryWithHandovers',
  'saveStJohnEntry',
  'saveExpense',
  'saveExpenseEdit',
  'saveProduction',
  'saveDispatchCount'
];

let scriptFake;
let fastFake;
let scriptUrl;
let fastUrl;

before(async () => {
  scriptFake = createScriptFake({ pin: PIN });
  fastFake = createFastFake({ pin: PIN, autoSyncMs: 40 });
  scriptUrl = await scriptFake.listen();
  fastUrl = await fastFake.listen();
});

after(async () => {
  await closeServer(scriptFake.server);
  await closeServer(fastFake.server);
  clearTestWriteTargets();
});

beforeEach(() => {
  setUseFastSave(false);
  setAllowFastSavePilot(true);
  clearTestWriteTargets();
  setTestWriteTargets({ scriptUrl, fastUrl });
  setOnline(true);
  localStorage.clear();
  setPin(PIN);
  scriptFake.state.applied.clear();
  scriptFake.state.calls.length = 0;
  scriptFake.state.dropReply = false;
  scriptFake.state.busyOnce = false;
  scriptFake.state.failPin = false;
  scriptFake.state.expenseEditConflictOnReplay = false;
  scriptFake.state.expenseEditConflictMismatch = false;
  fastFake.state.entries.clear();
  fastFake.state.calls.length = 0;
  fastFake.state.statusCalls.length = 0;
  fastFake.state.dropReply = false;
  fastFake.state.dropStatusReply = false;
  fastFake.state.unavailable = false;
  fastFake.state.fails = 0;
  fastFake.state.lockedUntil = 0;
  fastFake.state.forceSync = null;
  fastFake.state.forceReason = null;
  fastFake.state.forceResult = null;
  fastFake.state.omitResult = false;
  fastFake.state.autoSyncMs = 40;
  fastFake.state.expenseEditConflictOnReplay = false;
  fastFake.state.expenseEditConflictMismatch = false;
});

function payloads() {
  return samplePayloads('2026-12-20');
}

async function settle(pred, timeoutMs = 4000) {
  await flushOutbox({ force: true });
  return waitFor(async () => {
    await flushOutbox({ force: true });
    return pred(allItems()) ? allItems() : null;
  }, { timeoutMs });
}

describe('switch off (Apps Script path)', () => {
  for (const action of ACTIONS) {
    it(`writes ${action} to the script fake only`, async () => {
      setUseFastSave(false);
      const item = queueSave(payloads()[action]);
      assert.equal(item.route, 'script');
      await settle((list) => list.some((x) => x.id === item.id && x.state === 'landed'));
      assert.equal(scriptFake.state.calls.filter((c) => c.action === action).length >= 1, true);
      assert.equal(fastFake.state.calls.length, 0);
      assert.equal(getItem(item.id).state, 'landed');
    });
  }
});

describe('switch on (fast-save path)', () => {
  for (const action of ACTIONS) {
    it(`writes ${action} to the fast-save fake only`, async () => {
      setUseFastSave(true);
      fastFake.state.autoSyncMs = 30;
      const item = queueSave(payloads()[action]);
      assert.equal(item.route, 'fast');
      await settle((list) => {
        const it = list.find((x) => x.id === item.id);
        return it && (it.state === 'accepted' || it.state === 'landed');
      });
      assert.equal(fastFake.state.calls.some((c) => c.action === action), true);
      assert.equal(scriptFake.state.calls.length, 0);
      await settle((list) => list.some((x) => x.id === item.id && x.state === 'landed'));
      assert.equal(getItem(item.id).state, 'landed');
      assert.ok(fastFake.state.statusCalls.length >= 1, 'follows via /api/status');
    });
  }

  it('shows Saved once the server has it (accepted) before sync finishes', async () => {
    setUseFastSave(true);
    fastFake.state.autoSyncMs = -1;
    const item = queueSave(payloads().saveExpense);
    await settle((list) => list.some((x) => x.id === item.id && x.state === 'accepted'));
    assert.equal(getItem(item.id).state, 'accepted');
    assert.equal(fastFake.state.entries.get(item.id).sync, 'pending');
  });

  it('uses summarize wording from result when synced', async () => {
    setUseFastSave(true);
    fastFake.state.autoSyncMs = 20;
    const item = queueSave(payloads().saveExpense);
    await settle((list) => list.some((x) => x.id === item.id && x.state === 'landed'));
    assert.match(getItem(item.id).message, /expense row/);
  });
});

describe('fast-save statuses', () => {
  it('status poll batches ids and never double-saves', async () => {
    setUseFastSave(true);
    fastFake.state.autoSyncMs = -1;
    const a = queueSave(payloads().saveProduction);
    const b = queueSave(payloads().saveExpense);
    await settle((list) => list.filter((x) => x.state === 'accepted').length >= 2);
    const saves = fastFake.state.calls.length;
    await flushOutbox({ force: true });
    await flushOutbox({ force: true });
    assert.equal(fastFake.state.entries.size, 2);
    assert.equal(fastFake.state.calls.length, saves, 'no extra /api/save while polling');
    assert.ok(fastFake.state.statusCalls.some((c) => (c.entry_ids || []).length >= 1));
  });

  it('wholesale Sent back All (ok:true note) uses Not all saved wording', async () => {
    setUseFastSave(true);
    fastFake.state.forceSync = 'synced';
    fastFake.state.forceResult = sentBackAllRefusedResult(['Baguma']);
    const item = queueSave(payloads().saveEntryWithHandovers);
    await settle((list) => list.some((x) => x.id === item.id && x.state === 'landed'));
    const it = getItem(item.id);
    assert.match(it.message, /^Not all saved\. Sent back All was not saved: Stock left is already in the sheet for Baguma/);
    assert.match(it.message, /Tick Replace this day and save again/);
    assert.doesNotMatch(it.message, /sentBack/);
    assert.doesNotMatch(it.message, /1 kept:/);
  });

  it('wholesale Sent back All with some items saved prefixes the count', async () => {
    setUseFastSave(true);
    const result = sentBackAllRefusedResult(['Baguma']);
    result.wholesale.written = ['Obama'];
    fastFake.state.forceSync = 'synced';
    fastFake.state.forceResult = result;
    const item = queueSave(payloads().saveEntryWithHandovers);
    await settle((list) => list.some((x) => x.id === item.id && x.state === 'landed'));
    assert.match(getItem(item.id).message, /^1 item saved\. Not all saved\. Sent back All was not saved/);
  });

  it('expense refused uses Invalid expense rows wording', async () => {
    setUseFastSave(true);
    fastFake.state.forceSync = 'refused';
    fastFake.state.forceReason = 'invalid_expense_rows';
    fastFake.state.forceResult = expenseInvalidRowsResult('1 (positive amount)');
    const item = queueSave(payloads().saveExpense);
    await settle((list) => list.some((x) => x.id === item.id && x.state === 'rejected'));
    assert.match(getItem(item.id).message, /Invalid expense rows: 1 \(positive amount\)/);
  });

  it('production refused uses Not saved already-in-sheet wording', async () => {
    setUseFastSave(true);
    fastFake.state.forceSync = 'refused';
    fastFake.state.forceResult = productionAlreadyRecordedResult(['Baguma|day']);
    const item = queueSave(payloads().saveProduction);
    await settle((list) => list.some((x) => x.id === item.id && x.state === 'rejected'));
    const msg = getItem(item.id).message;
    assert.match(msg, /Not saved: these numbers are already in the sheet/);
    assert.match(msg, /Refresh, or tick Replace this day/);
    assert.match(msg, /Baguma Day/);
    assert.doesNotMatch(msg, /Kept the sheet/);
    assert.doesNotMatch(msg, /AP\d+/);
  });

  it('dispatch refused uses already-counted wording', async () => {
    setUseFastSave(true);
    fastFake.state.forceSync = 'refused';
    fastFake.state.forceResult = dispatchAlreadyCountedResult('Pascal');
    const item = queueSave(payloads().saveDispatchCount);
    await settle((list) => list.some((x) => x.id === item.id && x.state === 'rejected'));
    assert.match(getItem(item.id).message, /already counted by Pascal/);
  });

  it('expense edit goes through outbox + fast-save with one entry id', async () => {
    setUseFastSave(true);
    fastFake.state.autoSyncMs = 20;
    const item = queueSave(payloads().saveExpenseEdit);
    assert.equal(item.route, 'fast');
    await settle((list) => list.some((x) => x.id === item.id && x.state === 'landed'));
    assert.ok(fastFake.state.calls.some((c) => c.action === 'saveExpenseEdit' && c.entry_id === item.id));
    assert.ok(fastFake.state.statusCalls.length >= 1);
    assert.match(getItem(item.id).message, /Saved 1 change\(s\)/);
  });

  it('refused without result falls back to Sent back wording for stock_left', async () => {
    setUseFastSave(true);
    fastFake.state.omitResult = true;
    fastFake.state.forceSync = 'refused';
    fastFake.state.forceReason = 'stock_left_not_zero';
    const item = queueSave(payloads().saveEntryWithHandovers);
    await settle((list) => list.some((x) => x.id === item.id && x.state === 'rejected'));
    assert.match(getItem(item.id).message, /Not all saved\. Sent back All was not saved/);
  });

  it('needs_check says Ask Masa once and never resends by itself', async () => {
    setUseFastSave(true);
    fastFake.state.forceSync = 'needs_check';
    fastFake.state.forceReason = 'needs_check';
    const item = queueSave(payloads().saveDispatchCount);
    await settle((list) => list.some((x) => x.id === item.id && x.state === 'needs_check'));
    const it = getItem(item.id);
    assert.equal(it.message, '');
    assert.equal(statusLine(it), 'Ask Masa to check');
    assert.equal((statusLine(it).match(/Ask Masa/g) || []).length, 1);
    const calls = fastFake.state.calls.length;
    const statusBefore = fastFake.state.statusCalls.length;
    retry(item.id);
    await flushOutbox({ force: true });
    assert.equal(getItem(item.id).state, 'needs_check');
    assert.equal(fastFake.state.calls.length, calls);
    assert.equal(fastFake.state.statusCalls.length, statusBefore);
  });
});

describe('OK on accepted keeps following', () => {
  it('muted accepted still polls; refused shows again', async () => {
    setUseFastSave(true);
    fastFake.state.autoSyncMs = -1;
    const item = queueSave(payloads().saveEntryWithHandovers);
    await settle((list) => list.some((x) => x.id === item.id && x.state === 'accepted'));
    dismiss(item.id);
    assert.equal(getItem(item.id).muted, true);
    assert.equal(visibleItems().some((x) => x.id === item.id), false);
    assert.equal(allItems().some((x) => x.id === item.id), true);

    const row = fastFake.state.entries.get(item.id);
    row.sync = 'refused';
    row.reason = 'stock_left_not_zero';
    row.result = sentBackAllRefusedResult(['Baguma']);
    await settle((list) => list.some((x) => x.id === item.id && x.state === 'rejected'));
    const it = getItem(item.id);
    assert.equal(it.muted, false);
    assert.equal(visibleItems().some((x) => x.id === item.id), true);
    assert.match(it.message, /Not all saved/);
  });

  it('survives clear+reload of outbox storage shape (reopen)', async () => {
    setUseFastSave(true);
    fastFake.state.autoSyncMs = -1;
    const item = queueSave(payloads().saveProduction);
    await settle((list) => list.some((x) => x.id === item.id && x.state === 'accepted'));
    dismiss(item.id);
    // Simulate app reopen: storage still has the muted accepted row.
    const raw = localStorage.getItem('bakery.outbox.v1');
    localStorage.setItem('bakery.outbox.v1', raw);
    fastFake.finishRow(item.id);
    await settle((list) => !list.some((x) => x.id === item.id) || list.some((x) => x.id === item.id && x.state === 'landed'));
    // muted+landed is dropped
    assert.equal(allItems().some((x) => x.id === item.id && x.state === 'accepted'), false);
  });
});

describe('unknown status', () => {
  it('unknown after accepted becomes check (same id only on Send again)', async () => {
    setUseFastSave(true);
    fastFake.state.autoSyncMs = -1;
    const item = queueSave(payloads().saveExpense);
    await settle((list) => list.some((x) => x.id === item.id && x.state === 'accepted'));
    fastFake.state.entries.delete(item.id);
    await settle((list) => list.some((x) => x.id === item.id && x.state === 'check'), 8000);
    const it = getItem(item.id);
    assert.equal(it.state, 'check');
    assert.match(it.message, /Not on the server/);
    const before = fastFake.state.calls.length;
    retry(item.id);
    await settle((list) => list.some((x) => x.id === item.id && (x.state === 'accepted' || x.state === 'landed')));
    assert.ok(fastFake.state.calls.length > before);
    assert.ok(fastFake.state.entries.has(item.id));
  });
});

describe('dependent saves stay ordered', () => {
  it('holds expense edit while earlier expense save is accepted', async () => {
    setUseFastSave(true);
    fastFake.state.autoSyncMs = -1;
    const first = queueSave(payloads().saveExpense);
    await settle((list) => list.some((x) => x.id === first.id && x.state === 'accepted'));
    const edit = queueSave(payloads().saveExpenseEdit);
    assert.ok(blockedByEarlier(edit));
    await flushOutbox({ force: true });
    assert.equal(getItem(edit.id).state, 'waiting');
    assert.equal(fastFake.state.calls.some((c) => c.action === 'saveExpenseEdit'), false);
    fastFake.finishRow(first.id);
    await settle((list) => list.some((x) => x.id === first.id && x.state === 'landed'));
    await settle((list) => {
      const e = list.find((x) => x.id === edit.id);
      return e && (e.state === 'accepted' || e.state === 'landed' || e.state === 'sending');
    });
    assert.ok(fastFake.state.calls.some((c) => c.action === 'saveExpenseEdit'));
  });
});

describe('offline then online', () => {
  it('script path: queues offline and sends when online', async () => {
    setUseFastSave(false);
    setOnline(false);
    const item = queueSave(payloads().saveExpense);
    await flushOutbox({ force: true });
    assert.equal(getItem(item.id).state, 'waiting');
    setOnline(true);
    await settle((list) => list.some((x) => x.id === item.id && x.state === 'landed'));
  });

  it('fast path: queues offline and sends when online', async () => {
    setUseFastSave(true);
    setOnline(false);
    const item = queueSave(payloads().saveExpense);
    await flushOutbox({ force: true });
    assert.equal(fastFake.state.calls.length, 0);
    setOnline(true);
    await settle((list) => list.some((x) => x.id === item.id && (x.state === 'accepted' || x.state === 'landed')));
  });
});

describe('lost reply', () => {
  it('script path: resends same saveId after lost reply', async () => {
    setUseFastSave(false);
    scriptFake.state.dropReply = true;
    const item = queueSave(payloads().saveStJohnEntry);
    await flushOutbox({ force: true });
    scriptFake.state.dropReply = false;
    await settle((list) => list.some((x) => x.id === item.id && x.state === 'landed'), 6000);
  });

  it('fast path: lost save reply then status follow lands once', async () => {
    setUseFastSave(true);
    fastFake.state.autoSyncMs = 20;
    fastFake.state.dropReply = true;
    const item = queueSave(payloads().saveProduction);
    await flushOutbox({ force: true });
    fastFake.state.dropReply = false;
    await settle((list) => list.some((x) => x.id === item.id && x.state === 'landed'), 6000);
    assert.equal(fastFake.state.entries.size, 1);
  });

  it('lost reply while online does not report network offline', async () => {
    const { onNetworkStatus } = await import('../api.js');
    setUseFastSave(true);
    setOnline(true);
    const seen = [];
    onNetworkStatus((ok) => seen.push(ok));
    fastFake.state.dropReply = true;
    queueSave(payloads().saveExpense);
    await flushOutbox({ force: true });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(seen.includes(false), false, 'must not flip the No internet banner while online');
    fastFake.state.dropReply = false;
  });
});

describe('wrong PIN and lockout', () => {
  it('script path wrong PIN leaves save waiting', async () => {
    setUseFastSave(false);
    clearPin();
    setPin(BAD_PIN);
    const item = queueSave(payloads().saveExpense);
    await flushOutbox({ force: true });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(getItem(item.id).state, 'waiting');
    assert.match(getItem(item.id).message || '', /PIN/i);
  });

  it('fast path wrong PIN leaves save waiting', async () => {
    setUseFastSave(true);
    clearPin();
    setPin(BAD_PIN);
    const item = queueSave(payloads().saveExpense);
    await flushOutbox({ force: true });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(getItem(item.id).state, 'waiting');
  });

  it('fast path lockout after five wrong PINs', async () => {
    setUseFastSave(true);
    for (let i = 0; i < 5; i++) {
      clearPin();
      setPin(BAD_PIN);
      queueSave({ ...payloads().saveExpense, label: `bad ${i}` });
      await flushOutbox({ force: true });
      await new Promise((r) => setTimeout(r, 20));
      localStorage.setItem('bakery.outbox.v1', '[]');
    }
    clearPin();
    setPin(PIN);
    const item = queueSave(payloads().saveExpense);
    await flushOutbox({ force: true });
    await new Promise((r) => setTimeout(r, 50));
    const it = getItem(item.id);
    assert.equal(it.state, 'waiting');
    assert.equal(it.message, LOCKOUT_MESSAGE);
    assert.equal(statusLine(it), LOCKOUT_MESSAGE);
  });
});

describe('switching both ways with saves waiting', () => {
  it('switch on→off: waiting script-stamped save never hits fast-save', async () => {
    setUseFastSave(false);
    setOnline(false);
    const a = queueSave(payloads().saveExpense);
    setUseFastSave(true);
    const b = queueSave(payloads().saveProduction);
    setOnline(true);
    await settle((list) => {
      const A = list.find((x) => x.id === a.id);
      const B = list.find((x) => x.id === b.id);
      return A && B && A.state === 'landed' && (B.state === 'accepted' || B.state === 'landed');
    }, 6000);
    assert.equal(fastFake.state.calls.some((c) => c.action === 'saveExpense'), false);
    assert.equal(scriptFake.state.calls.some((c) => c.action === 'saveProduction'), false);
  });

  it('lost reply then switch flip still uses the stamped route only', async () => {
    setUseFastSave(true);
    fastFake.state.dropReply = true;
    const item = queueSave(payloads().saveEntryWithHandovers);
    await flushOutbox({ force: true });
    setUseFastSave(false);
    fastFake.state.dropReply = false;
    await settle((list) => list.some((x) => x.id === item.id && (x.state === 'accepted' || x.state === 'landed')), 6000);
    assert.equal(getItem(item.id).route, 'fast');
    assert.equal(scriptFake.state.calls.length, 0);
  });
});

describe('heading and reason text', () => {
  it('heading matches mixed list contents', () => {
    assert.equal(
      outboxHeading([
        { state: 'waiting', muted: false },
        { state: 'rejected', muted: false },
        { state: 'accepted', muted: false }
      ]),
      '1 waiting to send · 1 saved, finishing · 1 need a look'
    );
    assert.equal(
      outboxHeading([
        { state: 'accepted', muted: true },
        { state: 'rejected', muted: false }
      ]),
      '1 need a look'
    );
  });

  it('maps stock_left reason to Sent back All wording', () => {
    assert.match(reasonText('stock_left_not_zero'), /Not all saved\. Sent back All was not saved/);
    assert.match(reasonText('already_recorded'), /Not saved: these numbers are already in the sheet/);
  });

  it('tab_missing and conflict have plain staff wording; unknown codes never say already in the sheet', () => {
    assert.equal(reasonText('tab_missing'), 'Not saved: the sheet for that month is not ready. Tell Masa.');
    assert.equal(reasonText('conflict'), EXPENSE_EDIT_CONFLICT_MESSAGE);
    const unknown = reasonText('brand_new_server_code');
    assert.doesNotMatch(unknown, /already in the sheet/i);
    assert.doesNotMatch(unknown, /brand_new_server_code/);
    assert.match(unknown, /Tell Masa|did not accept/i);
  });

  it('cell codes such as BB88 never appear on screen (notes and dispatch layout lines)', () => {
    assert.doesNotMatch(staffSafeText('Cell BB88 and AP409 done'), /BB88|AP409/);
    assert.doesNotMatch(staffSafeText('Layout problem near BB88 — check the day block'), /BB88/);
    assert.doesNotMatch(
      staffSafeText('Someone changed these expenses after you opened them (BB88 now: Bakery: Transport 5500).'),
      /BB88/
    );
    const conflictNote = expenseEditConflictResult().note;
    assert.match(conflictNote, /BB88/);
    assert.doesNotMatch(staffSafeText(conflictNote), /BB88/);
  });

  it('dispatch layout title error becomes a complete sentence with no cell code', () => {
    const raw = 'BB88 is not the DISPATCH ROOM BALANCE title for 05/01/2026.';
    const out = staffSafeText(raw);
    assert.equal(out, DISPATCH_LAYOUT_MESSAGE);
    assert.doesNotMatch(out, /BB88|is not the/i);
    assert.match(out, /^The dispatch part/);
    // Stripping a cell-code subject must not leave a verb-first fragment.
    const frag = staffSafeText('AP12 was already filled on the sheet.');
    assert.doesNotMatch(frag, /^was\b/i);
    assert.doesNotMatch(frag, /AP12/);
    assert.match(frag, /Tell Masa|not ready/i);
  });

  it('statusLine shows only the unsure expense-edit line (no “reached the sheet” prefix)', () => {
    const line = statusLine({
      state: 'check',
      route: 'script',
      message: EXPENSE_EDIT_UNSURE_MESSAGE
    });
    assert.equal(line, EXPENSE_EDIT_UNSURE_MESSAGE);
    assert.doesNotMatch(line, /reached the sheet/i);
  });

  it('pollDelay caps at 30s so pending entries keep getting /api/status', () => {
    assert.equal(pollDelay({}, true), 3000);
    assert.equal(pollDelay({ pollTries: 0 }, false), 3000);
    assert.equal(pollDelay({ pollTries: 1 }, false), 6000);
    assert.equal(pollDelay({ pollTries: 2 }, false), 12000);
    assert.equal(pollDelay({ pollTries: 3 }, false), 24000);
    assert.equal(pollDelay({ pollTries: 4 }, false), 30000);
    assert.equal(pollDelay({ pollTries: 10 }, false), 30000);
  });

  it('statusLine never repeats Ask Masa', () => {
    assert.equal(
      statusLine({ state: 'needs_check', route: 'fast', message: '' }),
      'Ask Masa to check'
    );
    assert.equal(
      statusLine({ state: 'needs_check', route: 'fast', message: 'Ask Masa to check the books.' }),
      'Ask Masa to check the books.'
    );
    assert.equal(
      (statusLine({ state: 'needs_check', route: 'fast', message: 'Ask Masa to check the books.' }).match(/Ask Masa/g) || []).length,
      1
    );
    assert.equal(stateLabel({ state: 'needs_check', route: 'fast' }), 'Ask Masa to check');
  });

  it('currentRoute follows the switch', () => {
    setUseFastSave(false);
    assert.equal(currentRoute(), 'script');
    setUseFastSave(true);
    assert.equal(currentRoute(), 'fast');
  });
});

describe('per-phone fast-save pilot', () => {
  it('pilot on: new saves take the fast route while USE_FAST_SAVE stays off', async () => {
    setUseFastSave(false);
    setFastSavePilot(true);
    assert.equal(isFastSavePilotOn(), true);
    assert.equal(isFastSaveActive(), true);
    assert.equal(currentRoute(), 'fast');
    const item = queueSave(payloads().saveExpense);
    assert.equal(item.route, 'fast');
    await settle((list) => list.some((x) => x.id === item.id && (x.state === 'accepted' || x.state === 'landed')));
    assert.ok(fastFake.state.calls.some((c) => c.action === 'saveExpense'));
    assert.equal(scriptFake.state.calls.filter((c) => c.action === 'saveExpense').length, 0);
  });

  it('pilot off: stays on the script route', async () => {
    setUseFastSave(false);
    setFastSavePilot(false);
    assert.equal(isFastSavePilotOn(), false);
    assert.equal(currentRoute(), 'script');
    const item = queueSave(payloads().saveExpense);
    assert.equal(item.route, 'script');
    await settle((list) => list.some((x) => x.id === item.id && x.state === 'landed'));
    assert.equal(fastFake.state.calls.length, 0);
  });

  it('pilot is remembered after clearing session state (reopen)', () => {
    setUseFastSave(false);
    setFastSavePilot(true);
    assert.equal(localStorage.getItem('bakery.fastSave.pilot'), '1');
    // Simulate a later boot: USE_FAST_SAVE still false, storage still has the flag.
    assert.equal(isFastSavePilotOn(), true);
    assert.equal(isFastSaveActive(), true);
    assert.equal(currentRoute(), 'fast');
  });

  it('ALLOW_FAST_SAVE_PILOT false disables every phone’s pilot', () => {
    setUseFastSave(false);
    setFastSavePilot(true);
    setAllowFastSavePilot(false);
    assert.equal(isFastSavePilotOn(), false);
    assert.equal(isFastSaveActive(), false);
    assert.equal(currentRoute(), 'script');
    setAllowFastSavePilot(true);
    assert.equal(isFastSavePilotOn(), true);
    assert.equal(currentRoute(), 'fast');
  });

  it('rollback clears stored pilot so re-enable does not revive it', () => {
    setUseFastSave(false);
    setFastSavePilot(true);
    assert.equal(localStorage.getItem('bakery.fastSave.pilot'), '1');
    setAllowFastSavePilot(false);
    // App boot: applyPilotKillSwitch() when ALLOW_FAST_SAVE_PILOT is false.
    applyPilotKillSwitch();
    assert.equal(localStorage.getItem('bakery.fastSave.pilot'), null);
    setAllowFastSavePilot(true);
    assert.equal(isFastSavePilotOn(), false);
    assert.equal(currentRoute(), 'script');
  });

  it('switching pilot with saves queued keeps each stamped route; nothing hits both', async () => {
    setUseFastSave(false);
    setFastSavePilot(false);
    setOnline(false);
    const scriptItem = queueSave(payloads().saveExpense);
    assert.equal(scriptItem.route, 'script');
    setFastSavePilot(true);
    const fastItem = queueSave(payloads().saveProduction);
    assert.equal(fastItem.route, 'fast');
    setOnline(true);
    await settle((list) => {
      const A = list.find((x) => x.id === scriptItem.id);
      const B = list.find((x) => x.id === fastItem.id);
      return A && B && A.state === 'landed' && (B.state === 'accepted' || B.state === 'landed');
    }, 6000);
    assert.equal(getItem(scriptItem.id).route, 'script');
    assert.equal(getItem(fastItem.id).route, 'fast');
    assert.equal(fastFake.state.calls.some((c) => c.action === 'saveExpense'), false);
    assert.equal(scriptFake.state.calls.some((c) => c.action === 'saveProduction'), false);
  });
});

describe('expense edit conflict after lost reply', () => {
  function transportEdit(amount = 5500) {
    const base = payloads().saveExpenseEdit;
    return {
      ...base,
      payload: {
        ...base.payload,
        rows: [{ ...base.payload.rows[0], amount }]
      }
    };
  }

  it('script route: lost reply then matching conflict → saved (same id, no extra send pattern change)', async () => {
    setUseFastSave(false);
    scriptFake.state.expenseEditConflictOnReplay = true;
    scriptFake.state.dropReply = true;
    const item = queueSave(transportEdit(5500));
    await flushOutbox({ force: true });
    assert.equal(getItem(item.id).unconfirmedSend, true);
    assert.equal(getItem(item.id).state, 'waiting');
    scriptFake.state.dropReply = false;
    await settle((list) => list.some((x) => x.id === item.id && x.state === 'landed'), 8000);
    const it = getItem(item.id);
    assert.match(it.message, /Saved 1 change\(s\)/);
    assert.equal(it.saveId || it.id, item.id);
    assert.equal(it.unconfirmedSend, false);
    assert.equal(scriptFake.state.calls.filter((c) => c.action === 'saveExpenseEdit').length >= 2, true);
  });

  it('script route: lost reply then mismatch conflict → unsure (another phone changed values)', async () => {
    setUseFastSave(false);
    scriptFake.state.expenseEditConflictOnReplay = true;
    scriptFake.state.expenseEditConflictMismatch = true;
    scriptFake.state.dropReply = true;
    const item = queueSave(transportEdit(5500));
    await flushOutbox({ force: true });
    scriptFake.state.dropReply = false;
    await settle((list) => list.some((x) => x.id === item.id && x.state === 'check'), 8000);
    const it = getItem(item.id);
    assert.equal(it.message, EXPENSE_EDIT_UNSURE_MESSAGE);
    // Script-route check label must not prefix the unsure line.
    assert.equal(statusLine(it), EXPENSE_EDIT_UNSURE_MESSAGE);
    assert.doesNotMatch(statusLine(it), /reached the sheet/i);
  });

  it('fast route: lost reply then matching conflict → saved', async () => {
    setUseFastSave(true);
    fastFake.state.autoSyncMs = -1; // stay pending until we force refused on replay
    fastFake.state.expenseEditConflictOnReplay = true;
    fastFake.state.dropReply = true;
    const item = queueSave(transportEdit(5500));
    await flushOutbox({ force: true });
    assert.equal(getItem(item.id).unconfirmedSend, true);
    fastFake.state.dropReply = false;
    await settle((list) => list.some((x) => x.id === item.id && x.state === 'landed'), 8000);
    assert.match(getItem(item.id).message, /Saved 1 change\(s\)/);
  });

  it('fast route: lost reply then mismatch conflict → unsure', async () => {
    setUseFastSave(true);
    fastFake.state.autoSyncMs = -1;
    fastFake.state.expenseEditConflictOnReplay = true;
    fastFake.state.expenseEditConflictMismatch = true;
    fastFake.state.dropReply = true;
    const item = queueSave(transportEdit(5500));
    await flushOutbox({ force: true });
    fastFake.state.dropReply = false;
    await settle((list) => list.some((x) => x.id === item.id && x.state === 'check'), 8000);
    assert.equal(getItem(item.id).message, EXPENSE_EDIT_UNSURE_MESSAGE);
  });

  it('first-attempt conflict (got a reply) keeps Someone else changed message', async () => {
    setUseFastSave(true);
    fastFake.state.forceSync = 'refused';
    fastFake.state.forceReason = 'conflict';
    fastFake.state.forceResult = expenseEditConflictResult();
    const item = queueSave(transportEdit(5500));
    await settle((list) => list.some((x) => x.id === item.id && x.state === 'rejected'));
    assert.equal(getItem(item.id).message, EXPENSE_EDIT_CONFLICT_MESSAGE);
    assert.equal(getItem(item.id).unconfirmedSend || false, false);
  });

  it('expenseEditConflictsMatchRequest compares conflict.now to the edit', () => {
    const it = { payload: transportEdit(5500).payload };
    assert.equal(
      expenseEditConflictsMatchRequest(it, [{ cell: 'T18', now: 'Bakery: Transport 5500' }]),
      true
    );
    assert.equal(
      expenseEditConflictsMatchRequest(it, [{ cell: 'T18', now: 'Bakery: Transport 9900' }]),
      false
    );
  });
});

describe('fast-save refuse wording (conflict, tab_missing, codes)', () => {
  it('stale expense edit conflict shows plain reopen message, not the word conflict', async () => {
    setUseFastSave(true);
    fastFake.state.forceSync = 'refused';
    fastFake.state.forceReason = 'conflict';
    fastFake.state.forceResult = expenseEditConflictResult();
    const item = queueSave(payloads().saveExpenseEdit);
    await settle((list) => list.some((x) => x.id === item.id && x.state === 'rejected'));
    const msg = getItem(item.id).message;
    assert.equal(msg, EXPENSE_EDIT_CONFLICT_MESSAGE);
    assert.doesNotMatch(msg, /\bconflict\b/i);
    assert.doesNotMatch(msg, /BB88/);
  });

  it('tab_missing is not “already in the sheet” (was wrong fallthrough on production)', async () => {
    setUseFastSave(true);
    fastFake.state.forceSync = 'refused';
    fastFake.state.forceReason = 'tab_missing';
    fastFake.state.forceResult = tabMissingResult('JAN SALES', 'saveProduction');
    const item = queueSave(payloads().saveProduction);
    await settle((list) => list.some((x) => x.id === item.id && x.state === 'rejected'));
    const msg = getItem(item.id).message;
    assert.equal(msg, 'Not saved: the sheet for that month is not ready. Tell Masa.');
    assert.doesNotMatch(msg, /already in the sheet/i);
    assert.doesNotMatch(msg, /tab_missing/);
    assert.doesNotMatch(msg, /JAN SALES/);
  });

  it('unrecognised reason with production result never falls through to already in the sheet', async () => {
    setUseFastSave(true);
    fastFake.state.forceSync = 'refused';
    fastFake.state.forceReason = 'weird_new_reason';
    fastFake.state.forceResult = { ok: false, error: 'weird_new_reason', skipped: ['BB88'] };
    const item = queueSave(payloads().saveProduction);
    await settle((list) => list.some((x) => x.id === item.id && x.state === 'rejected'));
    const msg = getItem(item.id).message;
    assert.doesNotMatch(msg, /already in the sheet/i);
    assert.doesNotMatch(msg, /weird_new_reason/);
    assert.doesNotMatch(msg, /BB88/);
  });
});

describe('January 2027 production and dispatch dates', () => {
  it('config max dates reach 2027-01-31', () => {
    assert.equal(PRODUCTION_MAX_DATE, '2027-01-31');
    assert.equal(DISPATCH_MAX_DATE, '2027-01-31');
    assert.ok(PRODUCTION_MIN_DATE <= '2026-12-31');
    assert.ok(DISPATCH_MIN_DATE <= '2026-12-31');
  });

  for (const date of ['2026-12-31', '2027-01-01', '2027-01-31']) {
    it(`production accepts ${date}`, async () => {
      const res = await runMock('readProduction', { date }, PIN);
      assert.equal(res.ok, true, res.error);
      assert.equal(res.date, date);
    });

    it(`dispatch accepts ${date}`, async () => {
      const res = await runMock('readDispatch', { date }, PIN);
      assert.equal(res.ok, true, res.error);
      assert.equal(res.date, date);
    });
  }

  it('production still rejects after max (2027-02-01)', async () => {
    const res = await runMock('readProduction', { date: '2027-02-01' }, PIN);
    assert.equal(res.ok, false);
    assert.match(res.error || '', /01\/02\/2027|31\/01\/2027/);
  });

  it('dispatch still rejects after max (2027-02-01)', async () => {
    const res = await runMock('readDispatch', { date: '2027-02-01' }, PIN);
    assert.equal(res.ok, false);
    assert.match(res.error || '', /01\/02\/2027|31\/01\/2027/);
  });
});

describe('Postgres reads (/api/read)', () => {
  const READS = [
    ['ping', {}],
    ['dateHasEntries', { date: '2026-12-20', shop: 'Town' }],
    ['readReportSummary', { date: '2026-12-20', force: false }],
    ['readReportFull', { date: '2026-12-20', force: false }],
    ['readProduction', { date: '2026-12-20' }],
    ['readDispatch', { date: '2026-12-20' }],
    ['loadExpensesForEdit', { date: '2026-12-20' }]
  ];

  beforeEach(() => {
    fastFake.state.readCalls.length = 0;
    fastFake.state.readUnavailable = false;
    fastFake.state.dropReads = 0;
    fastFake.state.readDelayMs = 0;
    scriptFake.state.dropReads = 0;
  });

  it('switch on: every read goes to /api/read with { pin, action, payload } and returns the Apps Script shape', async () => {
    setUseFastSave(true);
    for (const [action, payload] of READS) {
      const before = scriptFake.state.calls.length;
      const res = await callApi(action, payload, { isWrite: false });
      assert.deepEqual(res, readResult(action, payload), action);
      assert.equal(scriptFake.state.calls.length, before, `${action} must not reach Apps Script`);
    }
    assert.deepEqual(fastFake.state.readCalls.map((c) => c.action), READS.map(([a]) => a));
    for (const c of fastFake.state.readCalls) {
      assert.equal(c.pin, PIN);
      assert.equal(typeof c.payload, 'object');
    }
    const ping = await callApi('ping', {});
    assert.equal(ping.ok, true);
    const dhe = await callApi('dateHasEntries', { date: '2026-12-20', shop: 'Home' });
    assert.equal(dhe.hasEntries, true);
    assert.equal('ok' in dhe, false);
  });

  it('switch on: Refresh sends force: true unchanged', async () => {
    setUseFastSave(true);
    const s = await callApi('readReportSummary', { date: '2026-12-20', force: true });
    const f = await callApi('readReportFull', { date: '2026-12-20', force: true });
    assert.equal(s.forceSeen, true);
    assert.equal(f.forceSeen, true);
    assert.deepEqual(fastFake.state.readCalls.map((c) => c.payload.force), [true, true]);
  });

  it('switch on: 401 wrong_pin clears the saved PIN like Apps Script', async () => {
    setUseFastSave(true);
    setPin(BAD_PIN);
    const res = await callApi('readReportSummary', { date: '2026-12-20' });
    assert.equal(res.ok, false);
    assert.equal(res.error, 'wrong_pin');
    assert.equal(getPin(), '');
    assert.equal(fastFake.state.readCalls.length, 1, 'wrong PIN is not retried');

    // Same behaviour on the Apps Script path.
    setUseFastSave(false);
    setPin(BAD_PIN);
    const res2 = await callApi('readReportSummary', { date: '2026-12-20' });
    assert.equal(res2.error, 'wrong_pin');
    assert.equal(getPin(), '');
  });

  it('switch on: 429 lockout returns locked and keeps the PIN', async () => {
    setUseFastSave(true);
    fastFake.state.lockedUntil = Date.now() + 600000;
    const res = await callApi('readProduction', { date: '2026-12-20' });
    assert.equal(res.ok, false);
    assert.equal(res.error, 'locked');
    assert.ok(res.retry_after_s > 0);
    assert.equal(getPin(), PIN);
  });

  it('switch on: network drops are retried READ_RETRIES times', async () => {
    setUseFastSave(true);
    fastFake.state.dropReads = 2;
    const res = await callApi('readDispatch', { date: '2026-12-20' });
    assert.equal(res.ok, true);
    assert.equal(fastFake.state.readCalls.length, 3);

    fastFake.state.readCalls.length = 0;
    fastFake.state.dropReads = 3;
    await assert.rejects(() => callApi('readDispatch', { date: '2026-12-20' }));
    assert.equal(fastFake.state.readCalls.length, 3);
  });

  it('switch on: 503 is retried, then succeeds', async () => {
    setUseFastSave(true);
    fastFake.state.readUnavailable = true;
    setTimeout(() => { fastFake.state.readUnavailable = false; }, 300);
    const res = await callApi('loadExpensesForEdit', { date: '2026-12-20' });
    assert.equal(res.ok, true);
  });

  it('pilot phone with the global switch off also reads from /api/read', async () => {
    setUseFastSave(false);
    setFastSavePilot(true);
    assert.equal(isFastSaveActive(), true);
    const res = await callApi('readProduction', { date: '2026-12-20' });
    assert.equal(res.ok, true);
    assert.equal(fastFake.state.readCalls.length, 1);
  });

  it('rollback (USE_FAST_SAVE = false): every read stays on Apps Script', async () => {
    setUseFastSave(false);
    for (const [action, payload] of READS) {
      const before = scriptFake.state.calls.length;
      const res = await callApi(action, payload, { isWrite: false });
      assert.deepEqual(res, readResult(action, payload), action);
      assert.equal(scriptFake.state.calls.length, before + 1, action);
    }
    assert.equal(fastFake.state.readCalls.length, 0);
  });
});
