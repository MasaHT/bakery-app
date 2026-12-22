import {
  DISPATCH_PRODUCTS,
  DISPATCH_MIN_DATE,
  DISPATCH_MAX_DATE,
  DISPATCH_ADMINS,
  DISPATCH_COIL,
  DISPATCH_COIL_FROM,
  DISPATCH_BACK_DAYS,
  DISPLAY_NAMES
} from '../config.js';
import { callApi, malawiToday, dmy, dmyText, daySerial, getLastRead, saveLastRead } from '../api.js';
import { queueSave, pendingFor, onOutboxChange, allItems, waitingText, statusLine as outboxStatusLine, staffSafeText } from '../outbox.js';
import { esc, num, setupDateControl, renderDayWarnings, getWho, onWhoChange, notifySaved, clearSaveToast } from '../app.js';

function displayName(n) {
  return DISPLAY_NAMES[n] || n;
}

function signed(n) {
  return n == null ? '' : (n > 0 ? '+' : '') + num(n);
}

function isAdmin(name) {
  return DISPATCH_ADMINS.includes(String(name || '').toLowerCase().replace(/\s+/g, ' ').trim());
}

export async function mount(panel) {
  const today = malawiToday();
  const initialDate = today >= DISPATCH_MIN_DATE && today <= DISPATCH_MAX_DATE ? today : DISPATCH_MAX_DATE;

  panel.innerHTML = `
    <h2>Dispatch room: evening count</h2>
    <p class="note">The dispatch manager counts the room after Home's closing stock is back (~7 PM). Enter 0 if none.</p>

    <div class="block">
      <label class="field-label" for="dp-date">Date (Malawi)</label>
      <div class="date-ctrl">
        <div class="date-top">
          <input id="dp-date" type="date" min="${DISPATCH_MIN_DATE}" max="${DISPATCH_MAX_DATE}" value="${initialDate}" />
          <button type="button" id="dp-refresh" class="btn-refresh">↻ Refresh</button>
        </div>
        <div id="dp-date-chips" class="date-chips"></div>
      </div>
      <div id="dp-day-warnings"></div>
    </div>

    <p id="dp-status" class="note" role="status" aria-live="polite">Checking the sheet…</p>
    <p id="dp-source" class="note lastknown-note" hidden></p>

    <div id="dp-content">
      <section class="card dp-back" id="dp-back" aria-label="Sent back to the dispatch room" hidden></section>
      <form id="dp-form" novalidate>
        <div id="dp-warnings"></div>

        <section class="card">
          <p class="dp-sub" id="dp-required-h" style="margin-top:0">Count each product in the room</p>
          <div id="dp-rows" class="dp-grid"></div>

          <p class="dp-sub">Count only, not balanced yet (optional)</p>
          <div id="dp-bananas" class="dp-grid"></div>
          <p id="dp-banana-note" class="note" hidden></p>
        </section>

        <section class="card">
          <label class="field-label" for="dp-who">Counted by (your name)</label>
          <input id="dp-who" type="text" maxlength="40" autocomplete="name" placeholder="Your name" />
        </section>

        <label class="replace-day" id="dp-correct-box" hidden>
          <input id="dp-correct" type="checkbox" />
          <span><strong>Correct this count</strong>
            <small>Masa or Pascal only. Every change is logged.</small>
          </span>
        </label>

        <button id="dp-save" class="save" type="submit">Save count</button>
        <p id="dp-save-msg" class="saved" role="status"></p>
        <p id="dp-save-err" class="form-hint" role="alert"></p>
      </form>

      <div id="dp-result" class="card" hidden style="margin-top:14px"></div>
    </div>
  `;

  const el = (id) => panel.querySelector('#dp-' + id);
  let dpState = null;
  let dpLoaded = '';
  let dpBusy = false;
  let dpSeq = 0;
  let dpSource = 'none'; // 'sheet' | 'lastknown' | 'none'
  let dpPending = null;  // a count saved on this phone for this date, not yet in the sheet

  setupDateControl(el('date'), el('date-chips'), { min: DISPATCH_MIN_DATE, max: DISPATCH_MAX_DATE });

  function updateWarnings() {
    el('day-warnings').innerHTML = renderDayWarnings(el('date').value, '');
  }

  // v49: from December, Gap = Counted + Home closing - Expected (the server sends home:true and an ok flag; green when |gap| < 10).
  function gapBad(r) {
    return r.ok != null ? !r.ok : !!r.gap;
  }

  // v50: with the sheet change applied (backOk) a Back column shows what Town and Home sent back into the room.
  function renderResultHtml(rows, bananas, backOk) {
    let totE = 0, totC = 0, totG = 0, totH = 0, totU = 0, totB = 0, red = 0, small = 0;
    const withHome = rows.some((r) => r.home);
    const withBack = withHome && !!backOk;
    const cols = (withHome ? 6 : 4) + (withBack ? 1 : 0);
    const body = rows.map((r) => {
      totE += r.expected || 0;
      totC += r.counted || 0;
      totG += r.gap || 0;
      totH += r.homeRet || 0;
      totU += r.usedDmg || 0;
      totB += r.back || 0;
      if (gapBad(r)) red++;
      else if (r.gap) small++;
      return `
        <tr>
          <td>${esc(displayName(r.name))}</td>
          <td>${num(r.expected)}</td>
          <td>${num(r.counted)}</td>
          ${withHome ? `<td>${num(r.homeRet || 0)}</td>${withBack ? `<td>${r.back ? num(r.back) : ''}</td>` : ''}<td>${r.usedDmg ? num(r.usedDmg) : ''}</td>` : ''}
          <td class="${r.gap == null ? '' : gapBad(r) ? 'dp-red' : 'dp-ok'}">${signed(r.gap)}</td>
        </tr>`;
    }).join('');
    const ban = (bananas || []).filter((b) => b.setUp).map((b) => `
      <tr>
        <td>${esc(b.name)}</td>
        <td class="dp-nt">—</td>
        <td>${b.counted == null ? '' : num(b.counted)}</td>
        ${withHome ? '<td></td><td></td>' : ''}${withBack ? '<td></td>' : ''}
        <td class="dp-nt">not tracked yet</td>
      </tr>`).join('');
    return `
      <table class="dp-tbl${withBack ? ' dp-tbl7' : ''}">
        <tr><th>Product</th><th>Expected</th><th>Counted</th>${withHome ? `<th>Home</th>${withBack ? '<th>Back</th>' : ''}<th>Used</th>` : ''}<th>Gap</th></tr>
        ${body}
        <tr class="dp-tot"><td>Total (${rows.length})</td><td>${num(totE)}</td><td>${num(totC)}</td>${withHome ? `<td>${num(totH)}</td>${withBack ? `<td>${totB ? num(totB) : ''}</td>` : ''}<td>${totU ? num(totU) : ''}</td>` : ''}<td>${signed(totG)}</td></tr>
        ${ban ? `<tr class="dp-sep"><td colspan="${cols}">Count only, not in totals</td></tr>${ban}` : ''}
      </table>
      ${withHome ? `<p class="note dp-formula" style="margin:6px 0 0">Gap = Counted + Home${withBack ? ' + Back' : ''} − Expected. Green under 10.</p>` : ''}
      ${red
        ? `<p class="warn-banner" style="margin:8px 0 0">${red} product(s) ${withHome ? 'are off by 10 or more' : "don't balance"} (red). Check for a missed entry or miscount.</p>`
        : `<p class="note" style="margin:8px 0 0">${small ? `All ${rows.length} products are OK (gaps under 10).` : `All ${rows.length} products balance.`}</p>`}`;
  }

  // v50: read-only. Town and Home type "Sent back" on their Wholesale screens; the room only checks it here.
  function renderBack(S) {
    const box = el('back');
    if (!S || S.backOk !== true) { box.hidden = true; box.innerHTML = ''; return; }
    const waka = S.backWakaOk === true; // v51: Wakawaka column once the sheet has it
    const rows = (S.products || []).filter((p) => (p.backTown || 0) > 0 || (p.backHome || 0) > 0 || (waka && (p.backWaka || 0) > 0));
    const all = S.backAll || {}, ticked = [['town', 'Town'], ['home', 'Home'], ['waka', 'Wakawaka']].filter(([k]) => all[k]).map(([, l]) => l);
    box.hidden = false;
    box.innerHTML = `<p class="dp-sub" style="margin-top:0">Sent back to the room today</p>` + (ticked.length ? `<p class="note" style="margin:0 0 6px">All Stock left sent back: ${esc(ticked.join(', '))}</p>` : '') + (rows.length ? `
      <table class="dp-tbl dp-back-tbl">
        <tr><th>Product</th><th>Town</th><th>Home</th>${waka ? '<th>Waka</th>' : ''}</tr>
        ${rows.map((p) => `<tr><td>${esc(displayName(p.name))}</td><td>${p.backTown ? num(p.backTown) : ''}</td><td>${p.backHome ? num(p.backHome) : ''}</td>${waka ? `<td>${p.backWaka ? num(p.backWaka) : ''}</td>` : ''}</tr>`).join('')}
      </table>
      <p class="note" style="margin:6px 0 0">Typed by the shops. Read only. Don't add it to your count.</p>` : '<p class="note" style="margin:0">Nothing sent back yet.</p>');
  }

  function render() {
    const S = dpState;
    dpPending = pendingFor('dispatch', (x) => x.date === dpLoaded)[0] || null;
    const locked = !!dpPending || (S.counted && !el('correct').checked);
    el('warnings').innerHTML = [
      S.windowNote ? `<p class="warn-banner">${esc(staffSafeText(S.windowNote))}</p>` : '',
      ...(S.problems || []).map((p) => `<p class="warn-banner">${esc(staffSafeText(p))}</p>`),
      ...(S.warnings || []).map((w) => `<p class="warn-banner">⚠ ${esc(staffSafeText(w))} You can still save.</p>`)
    ].join('');

    renderBack(S);

    const byName = {};
    (S.products || []).forEach((p) => { byName[p.name] = p; });
    const list = S.products?.length ? S.products.map((p) => p.name) : DISPATCH_PRODUCTS;
    el('required-h').textContent = `Count each product in the room (all ${list.length} required)`;

    // v49: Used/Dmg (breakfast, staff use, damaged) next to Counted. Hidden only when the sheet says it has no such column.
    const useUsed = S.usedOk !== false;
    const pc = dpPending ? dpPending.payload.counts || {} : null;
    const pu = dpPending ? dpPending.payload.usedDmg || {} : {};
    el('rows').classList.toggle('dp-list3', useUsed);
    const usedBox = (n, p, off, pending) => {
      if (!useUsed) return '';
      const uid = 'dp-u-' + n.replace(/\W/g, '');
      const v = pending ? (pu[n] ?? '') : (p.usedDmg == null ? '' : p.usedDmg);
      return `<input id="${uid}" data-dpu="${esc(n)}" class="${pending ? 'is-pending-cell' : ''}" type="number" min="0" max="99999" step="1" inputmode="numeric" placeholder="0" aria-label="${esc(displayName(n))} used or damaged" value="${esc(v)}"${off ? ' disabled' : ''} />`;
    };
    el('rows').innerHTML = (useUsed ? '<div class="dp-head" aria-hidden="true"><span class="dp-h"></span><span class="dp-h">Counted</span><span class="dp-h">Used/Dmg</span></div>' : '') + list.map((n) => {
      const p = byName[n] || {};
      const id = 'dp-q-' + n.replace(/\W/g, '');
      const isRec = p.counted != null;
      if (pc && !isRec) {
        return `
        <div class="dp-row">
          <label class="dp-name" for="${id}">${esc(displayName(n))} <span class="pending-tag">on this phone</span></label>
          <input id="${id}" class="is-pending-cell" data-dp="${esc(n)}" type="number" value="${esc(pc[n] ?? '')}" disabled />
          ${usedBox(n, p, true, true)}
        </div>`;
      }
      return `
        <div class="dp-row">
          <label for="${id}" class="dp-name${isRec ? ' pname' : ''}" style="${isRec ? 'color:var(--red);font-weight:650' : ''}">
            ${esc(displayName(n))}
            ${isRec ? '<span class="already-tag">already entered</span>' : ''}
          </label>
          <input id="${id}" data-dp="${esc(n)}" type="number" min="0" max="99999" step="1" inputmode="numeric" required value="${p.counted == null ? '' : p.counted}"${locked || !S.writable ? ' disabled' : ''} />
          ${usedBox(n, p, locked || !S.writable, false)}
        </div>`;
    }).join('');

    el('bananas').innerHTML = (S.bananas || []).map((b) => {
      const id = 'dp-b-' + b.name.replace(/\W/g, '');
      return `
        <div class="dp-row">
          <label class="dp-name" for="${id}">${esc(b.name)}</label>
          <input id="${id}" data-dpb="${esc(b.name)}" type="number" min="0" max="99999" step="1" inputmode="numeric" placeholder="optional" value="${b.counted == null ? '' : b.counted}"${locked || !S.writable || !b.setUp ? ' disabled' : ''} />
        </div>`;
    }).join('');

    const bananaNote = S.bananasUnknown ? 'Banana counts can be typed once the sheet has answered today (the phone does not know which banana rows are set up).' : S.bananaNote;
    el('banana-note').hidden = !bananaNote;
    el('banana-note').textContent = bananaNote || '';
    // Corrections overwrite a saved count, so they need a fresh sheet read (internet).
    el('correct-box').hidden = !S.counted || dpSource !== 'sheet' || !!dpPending;
    el('save').disabled = dpBusy || !S.writable || locked;
    el('save').textContent = S.counted ? 'Save correction' : 'Save count';
    if (dpPending) el('save').textContent = 'Saved on this phone';

    if (S.counted && S.result) {
      el('result').hidden = false;
      el('result').innerHTML = `<h3>Saved count${S.name ? ` · counted by ${esc(S.name)}` : ''}</h3>${renderResultHtml(S.result, S.bananas, S.backOk)}`;
    } else {
      el('result').hidden = true;
      el('result').innerHTML = '';
    }
  }

  function listFor(date) {
    return date >= DISPATCH_COIL_FROM ? [...DISPATCH_PRODUCTS, DISPATCH_COIL] : [...DISPATCH_PRODUCTS];
  }

  // Nothing known on this phone: empty boxes. Same date window as the sheet uses (today and up to 3 days back).
  function blankState(date) {
    const diff = daySerial(malawiToday()) - daySerial(date);
    let windowNote = '';
    if (diff < 0) windowNote = 'This date is in the future. Count today’s room or up to 3 days back.';
    else if (diff > DISPATCH_BACK_DAYS) windowNote = 'Counts can be entered for today and up to 3 days back only.';
    return {
      ok: true, date, products: listFor(date).map((name) => ({ name, counted: null, usedDmg: null })), bananas: [], bananasUnknown: true,
      counted: false, name: '', writable: !windowNote, windowNote, problems: [], warnings: [], synthetic: true
    };
  }

  function collectTyped() {
    const t = {};
    el('rows').querySelectorAll('input[data-dp]').forEach((i) => { if (!i.disabled && i.value !== '') t[i.dataset.dp] = i.value; });
    el('rows').querySelectorAll('input[data-dpu]').forEach((i) => { if (!i.disabled && i.value !== '') t['u|' + i.dataset.dpu] = i.value; });
    el('bananas').querySelectorAll('input[data-dpb]').forEach((i) => { if (!i.disabled && i.value !== '') t['b|' + i.dataset.dpb] = i.value; });
    return t;
  }

  function putTyped(t) {
    el('rows').querySelectorAll('input[data-dp]').forEach((i) => { if (!i.disabled && t[i.dataset.dp] != null) i.value = t[i.dataset.dp]; });
    el('rows').querySelectorAll('input[data-dpu]').forEach((i) => { if (!i.disabled && t['u|' + i.dataset.dpu] != null) i.value = t['u|' + i.dataset.dpu]; });
    el('bananas').querySelectorAll('input[data-dpb]').forEach((i) => { if (!i.disabled && t['b|' + i.dataset.dpb] != null) i.value = t['b|' + i.dataset.dpb]; });
  }

  function statusLine(date) {
    const S = dpState;
    if (dpPending) return `${dmy(date)} · ${waitingText(dpPending.route)}`;
    return `${dmy(date)} · ${S.counted ? `already counted${S.name ? ` by ${S.name}` : ''}` : 'not counted yet'}`;
  }

  async function loadDispatch(force = false, opts = {}) {
    const date = el('date').value;
    updateWarnings();
    if (dpBusy || (!force && date === dpLoaded && dpSource === 'sheet')) return;
    if (!date || date < DISPATCH_MIN_DATE || date > DISPATCH_MAX_DATE) {
      el('status').textContent = `The dispatch room count is set up for ${dmy(DISPATCH_MIN_DATE)}–${dmy(DISPATCH_MAX_DATE)} only.`;
      el('content').hidden = true;
      return;
    }

    const seq = ++dpSeq;
    let typed = date === dpLoaded && dpState ? collectTyped() : {};
    if (opts.typed) typed = Object.assign({}, opts.typed, typed);
    if (!el('who').value.trim()) el('who').value = getWho() || '';

    // 1) Show the form now: this phone's copy from earlier today, or empty boxes.
    if (!(dpSource === 'sheet' && date === dpLoaded)) {
      const last = getLastRead('dispatch', date);
      dpState = last ? JSON.parse(JSON.stringify(last.data)) : blankState(date);
      dpSource = last ? 'lastknown' : 'none';
      dpLoaded = date;
      el('correct').checked = false;
      render();
      putTyped(typed);
      el('content').hidden = false;
      el('source').textContent = last ? `Showing what this phone loaded at ${last.at}. The sheet may have changed since.` : '';
      el('source').hidden = !last;
    }
    el('status').textContent = `${statusLine(date)} · checking the sheet…`;
    el('refresh').disabled = true;

    // 2) Ask the sheet in the background.
    try {
      const data = await callApi('readDispatch', { date }, { isWrite: false });
      if (seq !== dpSeq) return;
      if (!data || !data.ok) {
        el('status').textContent = 'Could not load: ' + dmyText(data?.error || 'unknown error');
        return;
      }
      saveLastRead('dispatch', date, data);
      if (!dpBusy) typed = Object.assign(typed, collectTyped());
      dpState = data;
      dpSource = 'sheet';
      dpLoaded = date;
      el('correct').checked = false;
      render();
      if (!data.counted) putTyped(typed);
      el('source').hidden = true;
      el('content').hidden = false;
      el('status').textContent = statusLine(date);
      if (data.counted && Object.keys(typed).length && !dpPending) {
        el('save-err').textContent = `This day is already counted${data.name ? ' by ' + data.name : ''} in the sheet, so your typed numbers were not used.`;
        el('save-err').classList.add('show');
      }
    } catch (err) {
      if (seq !== dpSeq) return;
      el('status').textContent = `${statusLine(date)} · no answer from the sheet. You can still count and Save; the phone keeps it and sends it later.`;
    } finally {
      if (seq === dpSeq) {
        el('refresh').disabled = false;
        if (dpState) render();
        if (seq === dpSeq && !dpPending && dpState && !(dpState.counted)) putTyped(typed);
      }
    }
  }

  el('date').addEventListener('change', () => loadDispatch(true));
  el('refresh').addEventListener('click', () => loadDispatch(true));
  el('correct').addEventListener('change', function () {
    el('save-err').classList.remove('show');
    if (this.checked && !isAdmin(el('who').value)) {
      this.checked = false;
      el('save-err').textContent = 'Only Masa or Pascal can correct a saved count. Type your name first.';
      el('save-err').classList.add('show');
      return;
    }
    render();
  });

  el('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (dpBusy || !dpState || dpPending) return;
    el('save-msg').classList.remove('show');
    el('save-err').classList.remove('show');

    const who = el('who').value.trim();
    const counts = {};
    const bananas = {};
    const missing = [];
    el('rows').querySelectorAll('input[data-dp]').forEach((i) => {
      const v = i.value.trim();
      if (v === '') missing.push(i.dataset.dp);
      else counts[i.dataset.dp] = v;
    });
    el('bananas').querySelectorAll('input[data-dpb]').forEach((i) => {
      bananas[i.dataset.dpb] = i.value.trim();
    });
    const usedDmg = {};
    const badUsed = [];
    el('rows').querySelectorAll('input[data-dpu]').forEach((i) => {
      const v = i.value.trim();
      if (v === '') return; // blank = not sent
      if (!/^\d{1,5}$/.test(v)) badUsed.push(i.dataset.dpu);
      else usedDmg[i.dataset.dpu] = v;
    });

    if (missing.length) {
      el('save-err').textContent = `Enter a count for every product (0 if none): ${missing.join(', ')}.`;
      el('save-err').classList.add('show');
      return;
    }
    if (badUsed.length) {
      el('save-err').textContent = `Used/Dmg: whole number, 0 or more (${badUsed.join(', ')}).`;
      el('save-err').classList.add('show');
      return;
    }
    if (who.length < 2 || !/^[A-Za-z][A-Za-z .'\-]*$/.test(who)) {
      el('save-err').textContent = 'Type your name (letters only).';
      el('save-err').classList.add('show');
      el('who').focus();
      return;
    }

    const correction = !!(dpState.counted && el('correct').checked);
    const loaded = { counts: {}, name: dpState.name || '' };
    loaded.usedDmg = {};
    (dpState.products || []).forEach((p) => { loaded.counts[p.name] = p.counted; loaded.usedDmg[p.name] = p.usedDmg == null ? null : p.usedDmg; });

    // Kept on this phone; the sheet still checks it is blank (or that a correction is by Masa or Pascal) when it arrives.
    queueSave({
      screen: 'dispatch',
      action: 'saveDispatchCount',
      payload: { date: dpLoaded, who, counts, bananas, usedDmg, correction, loaded },
      label: `Dispatch count ${dmy(dpLoaded)}`,
      date: dpLoaded,
      meta: { who }
    });
    el('correct').checked = false;
    render();
    el('save-msg').textContent = `${waitingText()}.`;
    el('save-msg').classList.add('show');
    el('status').textContent = statusLine(dpLoaded);
    notifySaved('Saved on this phone');
  });

  const seen = {};
  allItems().forEach((x) => { seen[x.id] = `${x.state}|${x.message || ''}`; });
  onOutboxChange((list) => {
    list.forEach((x) => {
      const key = `${x.state}|${x.message || ''}`;
      const before = seen[x.id];
      seen[x.id] = key;
      if (x.screen !== 'dispatch' || before === key) return;
      const waitingNote = x.state === 'waiting' && String(x.message || '').trim();
      if (x.state !== 'landed' && x.state !== 'accepted' && x.state !== 'rejected' && x.state !== 'check' && x.state !== 'needs_check' && !waitingNote) return;
      if (!panel.isConnected || x.date !== el('date').value) return;
      const bad = x.state === 'rejected' || x.state === 'check' || x.state === 'needs_check' || waitingNote;
      if (bad) clearSaveToast();
      el('save-msg').classList.remove('show');
      el('save-err').classList.remove('show');
      el(bad ? 'save-err' : 'save-msg').textContent = outboxStatusLine(x);
      el(bad ? 'save-err' : 'save-msg').classList.add('show');
      const back = {};
      if (x.state === 'rejected') {
        Object.keys(x.payload.counts || {}).forEach((k) => { back[k] = x.payload.counts[k]; });
        Object.keys(x.payload.bananas || {}).forEach((k) => { if (x.payload.bananas[k] !== '') back['b|' + k] = x.payload.bananas[k]; });
        Object.keys(x.payload.usedDmg || {}).forEach((k) => { back['u|' + k] = x.payload.usedDmg[k]; });
      }
      if (!waitingNote) setTimeout(() => loadDispatch(true, { typed: back }), 0);
    });
  });

  onWhoChange((name) => {
    const w = el('who');
    if (w && !dpState?.counted) w.value = name;
  });

  await loadDispatch(true);
}
