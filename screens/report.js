// Daily report (read-only). Loads only when the Report tab is tapped.
// Short report first; "Show full details" loads the full old-app report on tap.
// The phone keeps only the last short headline (shown with "as of HH:MM" when offline); full details are never kept.
import { callApi, malawiToday, dmy, REPORT_HEAD_KEY, REPORT_STALE_KEY } from '../api.js';
import { allItems, onOutboxChange } from '../outbox.js';
import { esc, kw, setupDateControl } from '../app.js';
import { CLOSED_SHOPS, CLOSED_SHOPS_FROM } from '../config.js';

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/* ---- v22 closed shops -----------------------------------------------------
 * A shop in CLOSED_SHOPS (config.js) is closed for now, from CLOSED_SHOPS_FROM on.
 * On such a day, when the shop has no real numbers (sales not counted and no cash typed):
 *   - no red "not counted" warning for it, grey "Closed" pill, sales and cash "—";
 *   - its items leave Needs attention and the "N more" count.
 * If the shop has real numbers that day, the row and its items stay as they are.
 * The Apps Script works out the totals and already leaves an uncounted shop's sales out.
 *-------------------------------------------------------------------------- */
const shopKey = (n) => String(n || '').replace(/^Bypass\//i, '').replace(/\./g, '').trim().toLowerCase();
const CLOSED_KEYS = (CLOSED_SHOPS || []).map(shopKey);

function closedRuleOn(date) {
  return CLOSED_KEYS.length > 0 && (!CLOSED_SHOPS_FROM || String(date || '') >= CLOSED_SHOPS_FROM);
}
// Real numbers = sales counted, or cash typed. Those are never hidden.
function hasRealNumbers(s) {
  if (!s || s.isCredit) return false;
  return !!s.counted || s.cashKind === 'recorded' || s.cashKind === 'calculated';
}
// Closed-shop keys that are shown as Closed on this report day.
function closedShown(S, date) {
  if (!closedRuleOn(date) || !S) return [];
  return (S.shops || []).filter((s) => CLOSED_KEYS.includes(shopKey(s.name)) && !hasRealNumbers(s)).map((s) => shopKey(s.name));
}
function textShopKey(text, keys) {
  const t = String(text || '').toLowerCase();
  return keys.find((k) => k && t.includes(k)) || '';
}
function anomalyIsClosed(a, keys, shownKeys) {
  if (!a) return false;
  const k = a.shop ? shopKey(a.shop) : textShopKey(a.text, keys);
  if (!k || !keys.includes(k)) return false;
  // "no expenses" only matters for a counted shop, so it is never a closed-shop blank.
  return shownKeys.includes(k);
}

// Short report: returns a copy with the closed shops marked and their attention items removed.
export function applyClosedShort(r, full) {
  if (!r || !r.summary || !closedRuleOn(r.date)) return r;
  const S = r.summary;
  const shown = closedShown(S, r.date);
  if (!shown.length) return r;
  const out = Object.assign({}, r);
  const S2 = Object.assign({}, S);
  S2.shops = (S.shops || []).map((s) => (shown.includes(shopKey(s.name)) ? Object.assign({}, s, { closedShown: true }) : s));
  S2.shopsNotCounted = (S.shopsNotCounted || []).filter((n) => !shown.includes(shopKey(n)));
  S2.shopsCheckStock = (S.shopsCheckStock || []).filter((n) => !shown.includes(shopKey(n)));
  S2.expensesHeldBack = (S.expensesHeldBack || []).filter((h) => !shown.includes(shopKey(h.shop)));
  out.summary = S2;

  if (full && full.ok !== false && Array.isArray(full.anomalies)) {
    // Rebuild the short attention list the way the Apps Script does (rpPhoneSummary_), minus closed-shop items.
    const A = full.weekAttention || null;
    const dayAll = full.anomalies.slice();
    const day = dayAll.filter((a) => !anomalyIsClosed(a, CLOSED_KEYS, shown));
    let red = day.filter((a) => a.level === 'red');
    red = red.filter((a) => a.kind === 'checkStock').concat(red.filter((a) => a.kind !== 'checkStock'));
    const amber = day.filter((a) => a.level !== 'red');
    let weekRemoved = 0;
    const majors = [];
    if (A && Array.isArray(A.groups)) {
      A.groups.forEach((g) => (g.items || []).forEach((it) => {
        const k = textShopKey(it.text, CLOSED_KEYS);
        const drop = k && (it.date === r.date ? shown.includes(k) : closedRuleOn(it.date));
        if (drop) { weekRemoved++; return; }
        if (attnIsMajor(g.id, it.text)) majors.push({ group: g.id, date: it.date, text: it.text });
      }));
    } else if (A && A.majors) {
      A.majors.forEach((m) => majors.push(m));
    }
    majors.sort((a, b) => {
      const an = a.group === 'notChecked' ? 1 : 0, bn = b.group === 'notChecked' ? 1 : 0;
      if (an !== bn) return bn - an;
      const at = a.date === r.date ? 1 : 0, bt = b.date === r.date ? 1 : 0;
      if (at !== bt) return bt - at;
      if (a.date < b.date) return 1;
      if (a.date > b.date) return -1;
      return 0;
    });
    const week = [];
    majors.slice(0, 2).forEach((m) => {
      if (m.group === 'notChecked' || m.date !== r.date) week.push({ level: m.group === 'notChecked' ? 'red' : 'amber', text: m.text, week: true });
    });
    const nc = week.filter((w) => /not checked/.test(w.text));
    const foot = amber.filter((a) => /^Expense: /.test(a.text));
    const amberMain = amber.filter((a) => !foot.includes(a));
    const list = nc.concat(red, amberMain, week.filter((w) => !nc.includes(w)), foot);
    const total = dayAll.length + (A && A.count ? A.count : 0) + (A && A.questionCount ? A.questionCount : 0);
    const top = list.slice(0, 2).map((a) => ({ level: a.level || 'amber', text: a.text }));
    const removed = (dayAll.length - day.length) + weekRemoved;
    out.top = top;
    out.moreCount = Math.max(0, total - removed - top.length);
  } else {
    // No full details (offline copy): drop closed-shop items from the two shown lines; the count cannot be rebuilt.
    const top = (r.top || []).filter((t) => !anomalyIsClosed(t, CLOSED_KEYS, shown));
    out.moreCount = Math.max(0, (r.moreCount || 0) - ((r.top || []).length - top.length));
    out.top = top;
  }
  return out;
}
function attnIsMajor(groupId, text) {
  const t = String(text || '');
  if (['notChecked', 'cash', 'dispatch', 'production', 'other'].includes(groupId)) return true;
  if (groupId === 'closing' && /check stock/.test(t)) return true;
  if (groupId === 'closing' && /closing stock not entered/.test(t) && !/closing blank/.test(t)) return true;
  return false;
}

// Full details: hide closed-shop blanks in the attention cards and the shop list line.
export function applyClosedFull(f) {
  if (!f || !f.summary || !closedRuleOn(f.date)) return f;
  const shown = closedShown(f.summary, f.date);
  if (!shown.length) return f;
  const out = Object.assign({}, f);
  const S2 = Object.assign({}, f.summary);
  S2.shops = (f.summary.shops || []).map((s) => (shown.includes(shopKey(s.name)) ? Object.assign({}, s, { closedShown: true }) : s));
  S2.shopsNotCounted = (f.summary.shopsNotCounted || []).filter((n) => !shown.includes(shopKey(n)));
  S2.shopsCheckStock = (f.summary.shopsCheckStock || []).filter((n) => !shown.includes(shopKey(n)));
  S2.expensesHeldBack = (f.summary.expensesHeldBack || []).filter((h) => !shown.includes(shopKey(h.shop)));
  out.summary = S2;
  out.anomalies = (f.anomalies || []).filter((a) => !anomalyIsClosed(a, CLOSED_KEYS, shown));
  // "Home: nothing entered" style notes under Day sales.
  if (f.totals && Array.isArray(f.totals.caveats)) {
    out.totals = Object.assign({}, f.totals, { caveats: f.totals.caveats.filter((c) => !shown.includes(textShopKey(c, CLOSED_KEYS))) });
  }
  if (f.weekAttention && Array.isArray(f.weekAttention.groups)) {
    const A = Object.assign({}, f.weekAttention);
    let removed = 0;
    A.groups = f.weekAttention.groups.map((g) => {
      const items = (g.items || []).filter((it) => {
        const k = textShopKey(it.text, CLOSED_KEYS);
        const drop = k && (it.date === f.date ? shown.includes(k) : closedRuleOn(it.date));
        if (drop) removed++;
        return !drop;
      });
      return Object.assign({}, g, { items });
    }).filter((g) => g.items.length);
    A.count = Math.max(0, (f.weekAttention.count || 0) - removed);
    A.majors = (f.weekAttention.majors || []).filter((m) => {
      const k = textShopKey(m.text, CLOSED_KEYS);
      return !(k && (m.date === f.date ? shown.includes(k) : closedRuleOn(m.date)));
    });
    A.caughtUp = A.count === 0 && !(A.questionCount > 0);
    out.weekAttention = A;
  }
  return out;
}


function readHead() {
  try { const h = JSON.parse(localStorage.getItem(REPORT_HEAD_KEY) || 'null'); return h && h.data && h.date ? h : null; } catch (e) { return null; }
}
function saveHead(date, data) {
  try { localStorage.setItem(REPORT_HEAD_KEY, JSON.stringify({ date, data })); } catch (e) {}
}
function isStale() { try { return localStorage.getItem(REPORT_STALE_KEY) === '1'; } catch (e) { return false; } }
function clearStale() { try { localStorage.removeItem(REPORT_STALE_KEY); } catch (e) {} }

function asOf(r) {
  const m = /(\d{2}:\d{2})/.exec(String(r && r.generatedAt || ''));
  return m ? m[1] : '';
}

function shopFlag(s, S) {
  if (s.closedShown) return '<span class="rp-flag grey">Closed</span>';
  if (s.isCredit) return '';
  if (s.checkStock) return '<span class="rp-flag red">Check stock</span>';
  if (s.hasAny && !s.counted) return '<span class="rp-flag amber">Not counted</span>';
  if (!s.hasAny) return '<span class="rp-flag grey">Nothing entered</span>';
  if (s.cashKind !== 'recorded') return '<span class="rp-flag amber">No cash</span>';
  if ((S.noExpenses || []).includes(s.name)) return '<span class="rp-flag amber">No expenses</span>';
  if (s.gap > 0) return `<span class="rp-flag amber">Short ${esc(kw(s.gap))}</span>`;
  return '<span class="rp-flag ok">OK</span>';
}

function shopSales(s) {
  if (s.closedShown) return '—';
  if (!s.hasAny) return '—';
  if (!s.isCredit && !s.counted) return '<span class="rp-uncounted">not counted</span>';
  return esc(kw(s.sales));
}
function shopCash(s) {
  if (s.closedShown) return '—';
  if (s.isCredit) return '<span class="rp-dimtxt">on credit</span>';
  return s.cashKind === 'recorded' || s.cashKind === 'calculated' ? esc(kw(s.cash)) : '—';
}

export function renderShort(r) {
  const S = r.summary;
  const dow = DAYS[r.dow] || '';
  const dateLabel = `${dow} ${dmy(r.date).slice(0, 5)}`;
  if (!r.sources || !r.sources.wholesale || !r.sources.wholesale.ok) {
    return '<div class="rp-box"><p class="rp-warn">Could not read the sales sheet. This is a reading problem, not missing numbers. Tap Refresh to try again.</p></div>';
  }
  if (!r.sources.wholesale.found || !S) {
    return `<div class="rp-box"><p class="rp-hero-label">${esc(dateLabel)}</p><p class="rp-none">Nothing in the sales sheet for this day yet.</p>${r.sunday ? '<p class="note">Sunday — the bakery is closed.</p>' : ''}</div>`;
  }
  const notC = S.shopsNotCounted || [];
  const cs = S.shopsCheckStock || [];
  const warns = [];
  cs.forEach((n) => warns.push(`${n}: check stock — not counted`));
  notC.filter((n) => !cs.includes(n)).forEach((n) => warns.push(`${n}: Stock left not typed — not counted`));

  const boxes = [['Sales', S.sales], ['Expenses', S.expenses], ['Credit', S.credit]];
  if (S.cashGap > 0) boxes.push(['Cash short', S.cashGap, 'warn']);
  if (S.expensesFamily > 0) boxes.push(['Family money', S.expensesFamily]);

  const notes = [];
  (S.expensesHeldBack || []).forEach((h) => notes.push(`${esc(h.shop)} expenses ${esc(kw(h.amount))} left out of Money made (shop not counted).`));
  if (S.expensesFamily > 0) notes.push('Family money is not taken out of Money made.');
  if (S.expensesFarm > 0) notes.push(`Farm ${esc(kw(S.expensesFarm))} is not in Money made.`);
  if (S.expensesNotSplit > 0) notes.push(`${esc(kw(S.expensesNotSplit))} of expenses not marked Bakery or Family — not in Money made.`);

  const rows = (S.shops || []).map((s) => `<tr><td>${esc(s.name)}</td><td>${shopSales(s)}</td><td>${shopCash(s)}</td><td>${shopFlag(s, S)}</td></tr>`).join('');

  const top = r.top || [];
  let attn;
  if (!top.length) attn = '<p class="rp-caught">Nothing needs attention.</p>';
  else attn = `<ul class="rp-attn">${top.map((t) => `<li class="${t.level === 'red' ? 'red' : 'amber'}">${esc(t.text)}</li>`).join('')}</ul>` +
    (r.moreCount > 0 ? `<p class="rp-more-note">${r.moreCount} more in full details.</p>` : '');

  const mm = S.moneyMade;
  return `
    <div class="rp-box">
      <div class="rp-hero-row">
        <p class="rp-hero-label">Money made</p>
        <span class="rp-day">${esc(dateLabel)}</span>
      </div>
      <p class="rp-hero${mm < 0 ? ' neg' : ''}${notC.length ? ' partial' : ''}">${esc(kw(mm))}</p>
      ${warns.map((w) => `<p class="rp-warn">${esc(w)}</p>`).join('')}
      ${r.sunday ? '<p class="note">Sunday — the bakery is closed.</p>' : ''}
      <div class="rp-boxes">${boxes.map(([l, v, c]) => `<div class="${c || ''}"><small>${esc(l)}</small><strong>${esc(kw(v || 0))}</strong></div>`).join('')}</div>
      ${notes.map((n) => `<p class="rp-small">${n}</p>`).join('')}
      <table class="rp-shops-t"><thead><tr><th>Shop</th><th>Sales</th><th>Cash</th><th></th></tr></thead><tbody>${rows}</tbody></table>
    </div>
    <div class="rp-box">
      <h3 class="rp-attn-h">Needs attention</h3>
      ${attn}
    </div>`;
}

export async function mount(panel) {
  const today = malawiToday();
  panel.innerHTML = `
    <h2>Daily report</h2>
    <div class="block">
      <label class="field-label" for="rp-date">Day (Malawi)</label>
      <div class="date-ctrl">
        <div class="date-top">
          <input id="rp-date" type="date" max="${today}" value="${today}" />
          <button type="button" id="rp-refresh" class="btn-refresh">↻ Refresh</button>
        </div>
        <div id="rp-date-chips" class="date-chips"></div>
      </div>
    </div>
    <p id="rp-status" class="rp-status" role="status" aria-live="polite"></p>
    <p id="rp-pending" class="warn-banner" hidden></p>
    <div id="rp-short"></div>
    <button type="button" id="rp-more" class="rp-more-btn" aria-expanded="false" aria-controls="rp-full" hidden>Show full details</button>
    <div id="rp-full" hidden></div>
  `;
  const el = (id) => panel.querySelector('#rp-' + id);
  setupDateControl(el('date'), el('date-chips'), { maxToday: true });

  // The report is the sheet only. Saves still on this phone are not in it, and are never added in.
  function showPending() {
    const n = allItems().filter((x) => ['waiting', 'sending', 'check'].includes(x.state)).length;
    el('pending').hidden = !n;
    el('pending').textContent = n ? `${n} save(s) on this phone have not reached the sheet yet, so they are not in this report.` : '';
  }
  onOutboxChange(showPending);
  showPending();

  let seq = 0;
  let shownDate = '';
  let fullSeq = 0;

  function status(text, kind) {
    const s = el('status');
    s.textContent = text || '';
    s.className = 'rp-status' + (kind ? ' ' + kind : '');
  }
  function resetFull() {
    fullSeq++;
    const f = el('full');
    f.hidden = true; f.innerHTML = '';
    el('more').textContent = 'Show full details';
    el('more').setAttribute('aria-expanded', 'false');
  }
  function show(r) {
    el('short').innerHTML = renderShort(r);
    el('more').hidden = !(r.sources && r.sources.wholesale && r.sources.wholesale.ok && r.sources.wholesale.found);
  }

  async function load(force) {
    const date = el('date').value;
    if (!date) { status('Pick a day.'); return; }
    const my = ++seq;
    const useForce = !!force || isStale();
    if (shownDate !== date) resetFull();
    shownDate = date;
    const head = readHead();
    const headHere = head && head.date === date ? head : null;
    if (headHere) {
      show(applyClosedShort(headHere.data, null));
      status(`Saved copy, as of ${asOf(headHere.data)} (Malawi time). Getting the latest…`);
    } else {
      el('short').innerHTML = '<div class="rp-box rp-loading"><p>Loading the report…</p></div>';
      el('more').hidden = true;
      status('');
    }
    try {
      const wantFull = closedRuleOn(date);
      const [r, full] = await Promise.all([
        callApi('readReportSummary', { date, force: useForce }),
        wantFull ? callApi('readReportFull', { date, force: useForce }).catch(() => null) : Promise.resolve(null)
      ]);
      if (my !== seq) return;
      if (!r || r.ok === false) {
        if (r && r.error === 'wrong_pin') { status('The Family PIN on this phone is not right. Enter the PIN, then tap Refresh.', 'warn'); return; }
        status('Could not load the report' + (r && r.error ? ': ' + r.error : '') + '. Tap Refresh to try again.', 'warn');
        return;
      }
      const shownR = applyClosedShort(r, full);
      show(shownR);
      saveHead(date, shownR);
      if (useForce) clearStale();
      status(`As of ${asOf(r)} (Malawi time)${r.practice ? ' · Practice example numbers' : ''}.`);
    } catch (err) {
      if (my !== seq) return;
      if (headHere) {
        status(`No internet. Showing the last report saved on this phone, as of ${asOf(headHere.data)} (Malawi time). It may be old.`, 'offline');
      } else {
        el('short').innerHTML = '';
        el('more').hidden = true;
        const other = head && head.date !== date ? ` The last saved report on this phone is for ${dmy(head.date)}.` : '';
        status(`No internet. The report needs internet to load.${other}`, 'offline');
      }
    }
  }

  async function toggleFull() {
    const f = el('full'), btn = el('more');
    if (!f.hidden) { resetFull(); return; }
    const date = el('date').value;
    const my = ++fullSeq;
    f.hidden = false;
    btn.textContent = 'Hide full details';
    btn.setAttribute('aria-expanded', 'true');
    f.innerHTML = '<div class="rp-box rp-loading"><p>Loading full details…</p></div>';
    try {
      const [mod, r] = await Promise.all([import('./report-full.js'), callApi('readReportFull', { date, force: false })]);
      if (my !== fullSeq) return;
      if (!r || r.ok === false) throw new Error(r && r.error || 'not loaded');
      mod.renderFull(f, applyClosedFull(r));
    } catch (err) {
      if (my !== fullSeq) return;
      f.innerHTML = '<div class="rp-box"><p class="rp-warn">Full details could not load. They need internet. Tap "Hide full details", then try again.</p></div>';
    }
  }

  el('refresh').addEventListener('click', () => load(true));
  el('date').addEventListener('change', () => load(false));
  el('more').addEventListener('click', toggleFull);

  await load(false);

  mountedOnShow = () => {
    // No timer. Fetch again only when this phone saved something since, or the day changed.
    if (isStale() || shownDate !== el('date').value) load(false);
  };
}

let mountedOnShow = null;
export function onShow() {
  if (mountedOnShow) mountedOnShow();
}
