// Jumlop Bakery PWA configuration (mirrors v40/v41 live web app).
// Uses the live Apps Script Web App by default; open with ?mock=1 for Practice mode.
export const API_URL = 'https://script.google.com/macros/s/AKfycbxBJzt8s8W6DokJEC-ccTojIVn_-9TR3yyun_HYnWajXb32vDuLSCmS9rh8l77Q5ZvGXQ/exec';

const isMockOverride = (() => {
  try {
    return typeof location !== 'undefined' &&
      new URLSearchParams(location.search || '').get('mock') === '1';
  } catch (e) {
    return false;
  }
})();

export const DATA_MODE = (isMockOverride || !API_URL) ? 'mock' : 'live';
export const TIMEOUT_READ_MS = 15000;
export const TIMEOUT_WRITE_MS = 90000; // save-fix: was 25 s, shorter than the sheet's own 20 s lock wait + the save, so the phone gave up on saves that were still running
export const TIMEOUT_FAST_SAVE_MS = 15000; // fast-save answers quickly; sheet sync continues in the background
// Postgres reads are under 1 s on a cache hit, but a forced Refresh or a cold day can take 20+ s while the server re-reads the sheet.
export const TIMEOUT_FAST_READ_MS = 45000;
export const READ_RETRIES = 2;

// THE SWITCH for saves AND reads. false = today's Apps Script path for both (safe rollback).
// true = writes POST to FAST_SAVE_URL /api/save, and every read (ping, Wholesale, Report, Production,
// Dispatch, Expenses) POSTs to FAST_SAVE_URL /api/read, which answers from Postgres.
// Google Sheets is still updated in the background after each save.
// Flip back to false for a safe rollback: each queued save is stamped with its route at queue
// time, so one save is never sent to both places.
export let USE_FAST_SAVE = true;
/** Test-only helper. The live app flips USE_FAST_SAVE in this file directly. */
export function setUseFastSave(on) { USE_FAST_SAVE = !!on; }
export const FAST_SAVE_URL = 'https://jumlop-bakery.apps.grok.bot';

// Per-phone pilot: one real phone can use fast-save before everyone does.
// false = ignore every phone’s pilot flag and follow USE_FAST_SAVE only (rollback all pilots).
export let ALLOW_FAST_SAVE_PILOT = true;
/** Live rollback: set false in this file. Tests may call setAllowFastSavePilot. */
export function setAllowFastSavePilot(on) { ALLOW_FAST_SAVE_PILOT = !!on; }
export const FAST_SAVE_PILOT_KEY = 'bakery.fastSave.pilot';
/** Shell version shown next to the optional “Fast save on” pilot sign. */
export const APP_SHELL_VERSION = 'v32';

export function isFastSavePilotOn() {
  if (!ALLOW_FAST_SAVE_PILOT) return false;
  try { return localStorage.getItem(FAST_SAVE_PILOT_KEY) === '1'; } catch (e) { return false; }
}

export function setFastSavePilot(on) {
  try {
    if (on) localStorage.setItem(FAST_SAVE_PILOT_KEY, '1');
    else localStorage.removeItem(FAST_SAVE_PILOT_KEY);
  } catch (e) {}
}

/** Call on app open: when pilots are disabled for everyone, clear any stored per-phone flag. */
export function applyPilotKillSwitch() {
  if (!ALLOW_FAST_SAVE_PILOT) setFastSavePilot(false);
}

/** True when new saves and reads should take the fast route (global switch or this phone’s pilot). */
export function isFastSaveActive() {
  if (USE_FAST_SAVE) return true;
  return isFastSavePilotOn();
}

// Local automated tests only: sessionStorage bakery.test.fast=1 turns the switch on for this tab
// (survives reload). Only on localhost / 127.0.0.1 — ignored on the live GitHub Pages host.
try {
  const host = typeof location !== 'undefined' ? String(location.hostname || '') : '';
  const local = host === 'localhost' || host === '127.0.0.1';
  if (local && typeof sessionStorage !== 'undefined' && sessionStorage.getItem('bakery.test.fast') === '1') {
    USE_FAST_SAVE = true;
  }
} catch (e) {}

// v47 offline saves. PRACTICE_COPY stays false on the live app.
export const PRACTICE_COPY = false;
// true: the Apps Script (v47+) answers saves with saveOnce:true and applies one saveId once.
// If a reply ever comes back without saveOnce, the phone stops resending unclear saves on its own.
export const SERVER_SAVE_ONCE = true;

export const SHOPS = [
  { value: 'Town', label: 'Town' },
  { value: 'Home', label: 'Home' },
  { value: 'Bypass/Wakawaka', label: 'Wakawaka' },
  { value: "St John's", label: "St. John's" }
];

export const PRODUCTS = [
  'Baguma',
  'Obama',
  'Ntuwisa',
  'Triangle',
  'Sultan',
  'Pop',
  'Bin Laden',
  'Puff',
  'Mandazi',
  'Crocodile',
  'banana slice',
  'banana cup/swiss',
  'small cake',
  'Coil'
];

export const DEFAULT_PRODUCTS = [
  'Baguma',
  'Obama',
  'Ntuwisa',
  'Triangle',
  'Sultan',
  'Pop',
  'Bin Laden'
];

// v50: the 10 products that can be sent back to the dispatch room (same rows as the dispatch count), in the order of the shop screens.
export const RETURN_PRODUCTS = ['Baguma', 'Obama', 'Ntuwisa', 'Triangle', 'Sultan', 'Pop', 'Bin Laden', 'Puff', 'Mandazi', 'Coil'];
export const SENT_BACK_FROM = '2026-12-01'; // Town, Home and Wakawaka; not St. John's

export const TOWN_EXTRAS = ['Drinks', 'Milk', 'Coil'];

// Official key stays 'Bin Laden'; 4 Corner is shown as an alias so one row is used.
export const DISPLAY_NAMES = {
  'Bin Laden': 'Bin Laden (4 Corner)',
  'banana slice': 'banana slice (Banana slice cake)'
};

export const PRODUCT_ALIASES = {
  '4 corner': 'Bin Laden',
  '4corner': 'Bin Laden',
  'four corner': 'Bin Laden',
  'binladen': 'Bin Laden',
  'bin laden': 'Bin Laden',
  'donut': 'Mandazi',
  'donuts': 'Mandazi',
  'dons': 'Mandazi',
  'donald': 'Mandazi',
  'donalds': 'Mandazi',
  'yellow': 'Pop',
  'puffs': 'Puff',
  'ntwitsa': 'Ntuwisa',
  'twisa': 'Chintuwisa',
  'chintuwisa': 'Chintuwisa'
};

export const ST_JOHN_DEFAULTS = ['Baguma', 'Triangle', 'Sultan', 'Mandazi'];
export const ST_JOHN_PRODUCTS = [
  'Baguma', 'Triangle', 'Sultan', 'Mandazi',
  'Obama', 'Ntuwisa', 'Pop', 'Bin Laden',
  'Puff', 'banana cup/swiss', 'small cake', 'Coil'
];

export const HANDOVER_EXTRA = ['Drinks'];
export const HANDOVER_PRODUCTS = [...PRODUCTS, ...HANDOVER_EXTRA];
export const HANDOVER_DEFAULTS = ['Baguma', 'Triangle', 'Obama', 'Pop', 'Mandazi', 'Drinks'];
export const HANDOVER_LABELS = {
  Pop: 'Pop (yellow)',
  Triangle: 'Triangle (triangles)',
  'Bin Laden': 'Bin Laden (4 Corner)',
  'banana slice': 'banana slice (Banana slice cake)'
};
export const HANDOVER_SHOPS = ['Town', 'Home', 'Bypass/Wakawaka'];

export const EXPENSE_CATEGORIES = [
  'Fuel', 'Flour', 'Cooking oil', 'Sugar', 'Yeast', 'Packaging',
  'Transport', 'Electricity', 'Wages', 'Maintenance', 'Airtime', 'Other'
];
export const EXPENSE_USES = ['Bakery', 'Family', 'Farm'];
export const EXPENSE_USE_LABELS = {
  Bakery: 'Bakery operations',
  Family: 'Family',
  Farm: 'Farm'
};
export const EXPENSE_SHOPS = ['Home', 'Town', 'Wakawaka'];
export const EXPENSE_EDIT_DAYS_BACK = 3;

export const PRODUCTION_NAMES = [
  'Baguma', 'Obama', 'Ntuwisa', 'Triangle', 'Sultan', 'Pop', 'Bin Laden',
  'Puff', 'Mandazi', 'swizroll', 'banana cake', 'croisant', 'Coil'
];
export const PRODUCTION_DEFAULTS = PRODUCTION_NAMES.slice(0, 7);
export const PRODUCTION_MIN_DATE = '2026-11-07';
export const PRODUCTION_MAX_DATE = '2027-01-31'; // through January 2027

export const DISPATCH_PRODUCTS = [
  'Puff', 'Mandazi', 'Obama', 'Triangle', 'Sultan',
  'Pop', 'Chintuwisa', 'Baguma', 'Bin Laden'
];
export const DISPATCH_BANANAS = ['Banana cake', 'Banana slice'];
export const DISPATCH_COIL = 'Coil';
export const DISPATCH_COIL_FROM = '2026-11-19';
export const DISPATCH_MIN_DATE = '2026-11-17';
export const DISPATCH_MAX_DATE = '2027-01-31'; // through January 2027 (Coil stays from DISPATCH_COIL_FROM)
export const DISPATCH_BACK_DAYS = 3;
export const DISPATCH_ADMINS = ['masa', 'masateru', 'pascal'];

export const WHO_QUICK_NAMES = ['Mummy', 'Papa', 'Pascal', 'Lovemore', 'Masa', 'Godfrey'];

// v22 closed shops (Masa 15 Dec 2026): a shop listed here is closed for now (Wakawaka closed, maybe for a while).
// The Daily report then shows it as a grey "Closed" instead of red warnings, and leaves it out of Needs attention,
// unless that day has real numbers for it (sales counted or cash typed), which are always shown.
// The Apps Script has no settings the app reads, so the switch lives here.
// To reopen Wakawaka: change this to [] (or remove 'Wakawaka'), bump the cache in sw.js, and deploy.
// Staff can still enter for a closed shop; entry screens do not use this list.
export const CLOSED_SHOPS = ['Wakawaka'];
// First day the closed rule applies (YYYY-MM-DD). Earlier days keep showing as they were. '' = every day.
export const CLOSED_SHOPS_FROM = '2026-12-15';
