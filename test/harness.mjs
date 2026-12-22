/**
 * Minimal browser stubs so api.js / outbox.js can run under Node for tests.
 */
import { webcrypto } from 'node:crypto';

class MemoryStorage {
  constructor() { this.map = new Map(); }
  getItem(k) { return this.map.has(k) ? this.map.get(k) : null; }
  setItem(k, v) { this.map.set(String(k), String(v)); }
  removeItem(k) { this.map.delete(k); }
  clear() { this.map.clear(); }
  key(i) { return [...this.map.keys()][i] ?? null; }
  get length() { return this.map.size; }
}

export function installHarness() {
  const localStorage = new MemoryStorage();
  const g = globalThis;
  g.localStorage = localStorage;
  g.window = g.window || g;
  g.window.localStorage = localStorage;
  g.window.dispatchEvent = g.window.dispatchEvent || (() => {});
  g.document = g.document || {
    visibilityState: 'visible',
    addEventListener() {},
    hidden: false
  };
  g.__testOnline = true;
  if (!g.crypto) g.crypto = webcrypto;
  if (!g.crypto.randomUUID) {
    g.crypto.randomUUID = () => webcrypto.randomUUID();
  }
  return { localStorage };
}

export function setOnline(online) {
  globalThis.__testOnline = !!online;
}

export async function waitFor(fn, { timeoutMs = 5000, intervalMs = 25 } = {}) {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timeout');
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

export function samplePayloads(date = '2026-12-20') {
  return {
    saveEntryWithHandovers: {
      screen: 'wholesale',
      action: 'saveEntryWithHandovers',
      payload: {
        date,
        who: 'Test',
        shop: 'Town',
        morning: [{ name: 'Baguma', qty: 10 }],
        afternoon: [],
        stock: [],
        cash: '',
        replaceDay: false,
        hasEntry: true,
        handovers: []
      },
      label: `Wholesale Town ${date}`,
      date,
      meta: { shop: 'Town' }
    },
    saveStJohnEntry: {
      screen: 'wholesale',
      action: 'saveStJohnEntry',
      payload: {
        date,
        who: 'Test',
        shop: "St John's",
        morning: [{ name: 'Baguma', qty: 5 }],
        afternoon: [],
        paidAmount: '',
        replaceDay: false,
        hasEntry: true,
        handovers: []
      },
      label: `Wholesale St John's ${date}`,
      date,
      meta: { shop: "St John's" }
    },
    saveExpense: {
      screen: 'expenses',
      action: 'saveExpense',
      payload: {
        action: 'expense',
        date,
        who: 'Test',
        expenses: [{ shop: 'Town', category: 'Fuel', name: '', amount: 1000, use: 'Bakery' }]
      },
      label: `Expenses ${date}`,
      date
    },
    saveExpenseEdit: {
      screen: 'expenses',
      action: 'saveExpenseEdit',
      payload: {
        date,
        who: 'Test',
        rows: [{
          op: 'update',
          shop: 'Town',
          origShop: 'Town',
          origRow: 18,
          amount: 5500,
          category: 'Transport',
          use: 'Bakery',
          name: '',
          sig: '["Bakery: Transport",5000,"",""]'
        }]
      },
      label: `Expense edit ${date}`,
      date
    },
    saveProduction: {
      screen: 'production',
      action: 'saveProduction',
      payload: {
        date,
        replace: false,
        items: [{ name: 'Baguma', day: 100, night: '' }]
      },
      label: `Production ${date}`,
      date
    },
    saveDispatchCount: {
      screen: 'dispatch',
      action: 'saveDispatchCount',
      payload: {
        date,
        who: 'Test',
        counts: { Puff: 1 },
        bananas: {},
        usedDmg: {},
        correction: false,
        loaded: false
      },
      label: `Dispatch ${date}`,
      date,
      meta: { who: 'Test' }
    }
  };
}
