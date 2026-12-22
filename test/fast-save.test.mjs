/**
 * Automated tests against local fakes of Apps Script and the fast-save server.
 * Does not call live URLs. Uses made-up data only (no real bakery numbers or PIN secrets).
 */
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { installHarness, setOnline, waitFor, samplePayloads } from './harness.mjs';
import { createScriptFake, createFastFake, closeServer } from './fakes.mjs';

installHarness();

import { setUseFastSave } from '../config.js';
import {
  setPin,
  clearPin,
  setTestWriteTargets,
  clearTestWriteTargets
} from '../api.js';
import {
  queueSave,
  flushOutbox,
  allItems,
  getItem,
  retry,
  reasonText,
  currentRoute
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
  fastFake.state.entries.clear();
  fastFake.state.calls.length = 0;
  fastFake.state.dropReply = false;
  fastFake.state.unavailable = false;
  fastFake.state.fails = 0;
  fastFake.state.lockedUntil = 0;
  fastFake.state.forceSync = null;
  fastFake.state.forceReason = null;
  fastFake.state.autoSyncMs = 40;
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
      const after = await settle((list) => list.some((x) => x.id === item.id && x.state === 'landed'));
      assert.equal(getItem(item.id).state, 'landed');
      assert.ok(after);
    });
  }

  it('shows Saved once the server has it (accepted) before sync finishes', async () => {
    setUseFastSave(true);
    fastFake.state.autoSyncMs = 500;
    const item = queueSave(payloads().saveExpense);
    await settle((list) => list.some((x) => x.id === item.id && x.state === 'accepted'));
    assert.equal(getItem(item.id).state, 'accepted');
    assert.equal(fastFake.state.entries.get(item.id).sync, 'pending');
  });
});

describe('fast-save statuses', () => {
  it('duplicate entry_id returns current status and never double-saves', async () => {
    setUseFastSave(true);
    fastFake.state.autoSyncMs = -1; // stay pending
    const item = queueSave(payloads().saveProduction);
    await settle((list) => list.some((x) => x.id === item.id && x.state === 'accepted'));
    const callsBefore = fastFake.state.calls.length;
    await flushOutbox({ force: true });
    await flushOutbox({ force: true });
    assert.equal(fastFake.state.entries.size, 1);
    assert.ok(fastFake.state.calls.length > callsBefore);
    assert.ok(fastFake.state.calls.slice(1).every((c) => c.saveId === item.id || c.entry_id === item.id));
    const dupes = fastFake.state.calls.filter((c) => {
      // second+ posts for same id
      return (c.saveId === item.id || c.entry_id === item.id);
    });
    assert.ok(dupes.length >= 2);
  });

  it('refused shows reason and stays rejected (no auto resend)', async () => {
    setUseFastSave(true);
    fastFake.state.forceSync = 'refused';
    fastFake.state.forceReason = 'stock_left_not_zero';
    const item = queueSave(payloads().saveEntryWithHandovers);
    await settle((list) => list.some((x) => x.id === item.id && x.state === 'rejected'));
    const it = getItem(item.id);
    assert.equal(it.state, 'rejected');
    assert.match(it.message, /Stock left/i);
    const calls = fastFake.state.calls.length;
    await new Promise((r) => setTimeout(r, 80));
    await flushOutbox({ force: true });
    assert.equal(getItem(item.id).state, 'rejected');
    // no further auto posts after terminal refuse
    assert.equal(fastFake.state.calls.length, calls);
  });

  it('needs_check tells staff to check and never resends by itself', async () => {
    setUseFastSave(true);
    fastFake.state.forceSync = 'needs_check';
    fastFake.state.forceReason = 'needs_check';
    const item = queueSave(payloads().saveDispatchCount);
    await settle((list) => list.some((x) => x.id === item.id && x.state === 'needs_check'));
    const it = getItem(item.id);
    assert.equal(it.state, 'needs_check');
    assert.match(it.message, /Ask Masa/i);
    const calls = fastFake.state.calls.length;
    retry(item.id); // must no-op
    await flushOutbox({ force: true });
    assert.equal(getItem(item.id).state, 'needs_check');
    assert.equal(fastFake.state.calls.length, calls);
  });
});

describe('offline then online', () => {
  it('script path: queues offline and sends when online', async () => {
    setUseFastSave(false);
    setOnline(false);
    const item = queueSave(payloads().saveExpense);
    await flushOutbox({ force: true });
    assert.equal(getItem(item.id).state, 'waiting');
    assert.equal(scriptFake.state.calls.length, 0);
    setOnline(true);
    await settle((list) => list.some((x) => x.id === item.id && x.state === 'landed'));
    assert.equal(scriptFake.state.calls.length >= 1, true);
  });

  it('fast path: queues offline and sends when online', async () => {
    setUseFastSave(true);
    setOnline(false);
    const item = queueSave(payloads().saveExpense);
    await flushOutbox({ force: true });
    assert.equal(getItem(item.id).state, 'waiting');
    assert.equal(fastFake.state.calls.length, 0);
    setOnline(true);
    await settle((list) => list.some((x) => x.id === item.id && (x.state === 'accepted' || x.state === 'landed')));
    assert.equal(fastFake.state.calls.length >= 1, true);
  });
});

describe('lost reply', () => {
  it('script path: resends same saveId after lost reply (save-once)', async () => {
    setUseFastSave(false);
    scriptFake.state.dropReply = true;
    const item = queueSave(payloads().saveStJohnEntry);
    await flushOutbox({ force: true });
    // first attempt destroyed
    assert.ok(scriptFake.state.calls.length >= 1 || getItem(item.id).state === 'waiting' || getItem(item.id).state === 'sending');
    scriptFake.state.dropReply = false;
    await settle((list) => list.some((x) => x.id === item.id && x.state === 'landed'), 6000);
    assert.equal(getItem(item.id).state, 'landed');
  });

  it('fast path: lost reply then poll/resend same entry_id lands once', async () => {
    setUseFastSave(true);
    fastFake.state.autoSyncMs = 20;
    fastFake.state.dropReply = true;
    const item = queueSave(payloads().saveProduction);
    await flushOutbox({ force: true });
    fastFake.state.dropReply = false;
    await settle((list) => list.some((x) => x.id === item.id && x.state === 'landed'), 6000);
    assert.equal(fastFake.state.entries.size, 1);
    assert.equal(getItem(item.id).state, 'landed');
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
    assert.match(getItem(item.id).message || '', /PIN/i);
  });

  it('fast path lockout after five wrong PINs', async () => {
    setUseFastSave(true);
    for (let i = 0; i < 5; i++) {
      clearPin();
      setPin(BAD_PIN);
      const item = queueSave({ ...payloads().saveExpense, label: `bad ${i}` });
      await flushOutbox({ force: true });
      await new Promise((r) => setTimeout(r, 20));
      // dismiss leftover waiting items from prior fails so next can send
      localStorage.setItem('bakery.outbox.v1', '[]');
    }
    clearPin();
    setPin(PIN);
    const item = queueSave(payloads().saveExpense);
    await flushOutbox({ force: true });
    await new Promise((r) => setTimeout(r, 50));
    const it = getItem(item.id);
    assert.equal(it.state, 'waiting');
    assert.match(it.message || '', /Wait/i);
  });
});

describe('switching both ways with saves waiting', () => {
  it('switch on→off: waiting script-stamped save never hits fast-save', async () => {
    setUseFastSave(false);
    setOnline(false);
    const a = queueSave(payloads().saveExpense);
    assert.equal(a.route, 'script');
    setUseFastSave(true);
    const b = queueSave(payloads().saveProduction);
    assert.equal(b.route, 'fast');
    setOnline(true);
    await settle((list) => {
      const A = list.find((x) => x.id === a.id);
      const B = list.find((x) => x.id === b.id);
      return A && B && A.state === 'landed' && (B.state === 'accepted' || B.state === 'landed');
    }, 6000);
    assert.ok(scriptFake.state.calls.some((c) => c.action === 'saveExpense'));
    assert.ok(fastFake.state.calls.some((c) => c.action === 'saveProduction'));
    assert.equal(scriptFake.state.calls.some((c) => c.action === 'saveProduction'), false);
    assert.equal(fastFake.state.calls.some((c) => c.action === 'saveExpense'), false);
  });

  it('switch off→on: waiting fast-stamped save never hits script', async () => {
    setUseFastSave(true);
    setOnline(false);
    const a = queueSave(payloads().saveDispatchCount);
    assert.equal(a.route, 'fast');
    setUseFastSave(false);
    const b = queueSave(payloads().saveStJohnEntry);
    assert.equal(b.route, 'script');
    setOnline(true);
    await settle((list) => {
      const A = list.find((x) => x.id === a.id);
      const B = list.find((x) => x.id === b.id);
      return A && B && (A.state === 'accepted' || A.state === 'landed') && B.state === 'landed';
    }, 6000);
    assert.ok(fastFake.state.calls.some((c) => c.action === 'saveDispatchCount'));
    assert.ok(scriptFake.state.calls.some((c) => c.action === 'saveStJohnEntry'));
    assert.equal(fastFake.state.calls.some((c) => c.action === 'saveStJohnEntry'), false);
    assert.equal(scriptFake.state.calls.some((c) => c.action === 'saveDispatchCount'), false);
  });

  it('lost reply then switch flip still uses the stamped route only', async () => {
    setUseFastSave(true);
    fastFake.state.dropReply = true;
    const item = queueSave(payloads().saveEntryWithHandovers);
    await flushOutbox({ force: true });
    setUseFastSave(false); // flip while unclear
    fastFake.state.dropReply = false;
    await settle((list) => list.some((x) => x.id === item.id && (x.state === 'accepted' || x.state === 'landed')), 6000);
    assert.equal(getItem(item.id).route, 'fast');
    assert.equal(scriptFake.state.calls.length, 0);
    assert.ok(fastFake.state.entries.has(item.id));
  });
});

describe('reason text', () => {
  it('maps known refusal codes to short plain words', () => {
    assert.match(reasonText('stock_left_not_zero'), /Stock left/i);
    assert.match(reasonText('expense_ledger_full'), /full/i);
    assert.match(reasonText('needs_check'), /Ask Masa/i);
  });
});

describe('currentRoute follows the switch', () => {
  it('reflects USE_FAST_SAVE', () => {
    setUseFastSave(false);
    assert.equal(currentRoute(), 'script');
    setUseFastSave(true);
    assert.equal(currentRoute(), 'fast');
  });
});

