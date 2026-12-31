// Drill from a report figure to the general ledger lines behind it.
// One dialog that moves between three views: the accounts behind a figure (when it covers more than one),
// one account's lines (paged), and a whole journal. Back steps out again.
//
// openGlDrill({ ctx, base, title, accounts: [{ id, code, name }], from, to, basis, note })
//   basis 'closing'  - the figure is a balance: lines run from the opening balance at `from` to the closing balance at `to`
//   basis 'movement' - the figure is the period's debit less credit: lines run from zero
import { supabase } from './supabase.js';
import { ui } from './ui.js';

const PAGE = 200;

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}
function btn(text, cls, onClick) {
  const b = el('button', `btn ${cls}`.trim(), text);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (n) => Number(n).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const signed = (n) => (n < 0 ? `(${money(-n)})` : money(n));
const plain = (n) => (Math.abs(n) < 0.005 ? '' : money(n));
const num0 = (n) => Number(n).toLocaleString(undefined, { maximumFractionDigits: 0 });
const nice = (s) => (s ? String(s).replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()) : '');
const th = (t, right) => `<th${right ? ' style="text-align:right"' : ''}>${t}</th>`;
const codeSort = (x, y) => String(x.code).localeCompare(String(y.code), undefined, { numeric: true });

export async function openGlDrill({ ctx, base, title, accounts, from, to, basis = 'closing', note = '' }) {
  if (!accounts.length) return ui.info('There are no accounts behind this figure.');
  const movement = basis === 'movement';
  const node = el('div');
  node.innerHTML = '<p class="muted">Loading...</p>';
  const done = ui.dialog({ title, node, wide: true, dismissValue: 'close', buttons: [{ label: 'Close', value: 'close', className: 'btn-ghost' }] });

  const accById = new Map(accounts.map((a) => [a.id, a]));
  let summary;
  try {
    const { data, error } = await supabase.rpc('period_balance_summary', {
      p_company: ctx.companyId, p_from: from, p_to: to, p_account: accounts.length === 1 ? accounts[0].id : null,
    });
    if (error) throw error;
    const got = new Map(data.filter((r) => accById.has(r.r_account_id)).map((r) => [r.r_account_id, r]));
    summary = accounts.map((a) => {
      const r = got.get(a.id) || {};
      return {
        id: a.id, code: a.code, name: a.name, opening: Number(r.r_opening) || 0, debit: Number(r.r_debit) || 0,
        credit: Number(r.r_credit) || 0, closing: Number(r.r_closing) || 0, lines: Number(r.r_lines) || 0,
      };
    }).sort(codeSort);
  } catch (e) {
    node.innerHTML = '';
    ui.errorFrom(e, 'Could not load the general ledger.');
    return done;
  }

  const stack = [];
  const show = (view) => { stack.push(view); view(); };
  const back = () => { stack.pop(); stack[stack.length - 1](); };
  const backBtn = () => (stack.length > 1 ? btn('Back', 'btn-ghost', back) : null);
  const head = (...parts) => {
    const h = el('div');
    h.style.cssText = 'display:flex;gap:.6rem;align-items:center;flex-wrap:wrap;margin-bottom:.6rem';
    h.append(...parts.filter(Boolean));
    return h;
  };
  const period = `${from} to ${to} · amounts in ${base} · ledger signs: debit positive, credit in brackets`;

  /* ---------- the accounts behind a figure ---------- */

  function accountsView() {
    const t = summary.reduce((s, a) => ({ o: s.o + a.opening, d: s.d + a.debit, c: s.c + a.credit, cl: s.cl + a.closing }), { o: 0, d: 0, c: 0, cl: 0 });
    const body = summary.map((a) => `<tr class="clickable" data-id="${a.id}"><td>${esc(a.code)}</td><td>${esc(a.name)}</td>
      ${movement ? '' : `<td class="num">${signed(a.opening)}</td>`}<td class="num">${plain(a.debit)}</td><td class="num">${plain(a.credit)}</td>
      <td class="num">${signed(movement ? a.debit - a.credit : a.closing)}</td><td class="num">${num0(a.lines)}</td></tr>`).join('');
    const wrap = el('div', 'table-wrap');
    wrap.innerHTML = `<table class="grid"><thead><tr>${th('Code')}${th('Account')}${movement ? '' : th('Opening', 1)}${th('Debit', 1)}${th('Credit', 1)}
      ${th(movement ? 'Net' : 'Closing', 1)}${th('Lines', 1)}</tr></thead><tbody>${body}
      <tr class="row-root"><td></td><td>Total</td>${movement ? '' : `<td class="num">${signed(t.o)}</td>`}<td class="num">${money(t.d)}</td>
      <td class="num">${money(t.c)}</td><td class="num">${signed(movement ? t.d - t.c : t.cl)}</td><td></td></tr></tbody></table>`;
    wrap.addEventListener('click', (e) => {
      const tr = e.target.closest('tr[data-id]');
      if (tr) show(accountView(summary.find((a) => a.id === tr.dataset.id)));
    });
    const info = [period, 'Click an account to see its lines.', note].filter(Boolean).join(' · ');
    node.replaceChildren(el('p', 'muted', info), wrap);
  }

  /* ---------- one account, paged ---------- */

  function accountView(a) {
    let page = 0;
    let total = 0;
    const opening = movement ? 0 : a.opening;
    const closing = movement ? a.debit - a.credit : a.closing;

    async function load() {
      node.replaceChildren(head(backBtn(), el('strong', '', `${a.code} - ${a.name}`)), el('p', 'muted', 'Loading...'));
      const { data, error } = await supabase.rpc('gl_lines_page', {
        p_company: ctx.companyId, p_from: from, p_to: to, p_account: a.id,
        p_search: null, p_offset: page * PAGE, p_limit: PAGE, p_opening: opening,
      });
      if (error) { node.replaceChildren(head(backBtn())); return ui.errorFrom(error, 'Could not load the general ledger.'); }
      total = data.length ? Number(data[0].r_total) : (page === 0 ? 0 : total);
      render(data);
    }

    function render(rows) {
      const first = total ? page * PAGE + 1 : 0;
      const last = Math.min(total, page * PAGE + rows.length);
      const lastPage = last >= total;
      const prev = btn('Previous', '', () => { page -= 1; load(); });
      const next = btn('Next', '', () => { page += 1; load(); });
      prev.disabled = page === 0;
      next.disabled = lastPage;
      const info = el('span', 'muted', total ? `Lines ${num0(first)} to ${num0(last)} of ${num0(total)}` : 'No lines in this period.');
      const top = head(backBtn(), el('strong', '', `${a.code} - ${a.name}`), el('span', 'spacer'), info);
      if (total > PAGE) top.append(prev, next);

      const body = rows.map((r) => {
        const orig = r.r_currency === base ? '' : `${esc(r.r_currency)} ${signed(Number(r.r_trx_debit) - Number(r.r_trx_credit))}`;
        const open = r.r_journal_no ? ` class="clickable" data-jno="${esc(r.r_journal_no)}"` : '';
        return `<tr${open}><td>${r.r_date}</td><td>${esc(r.r_journal_no || '')}</td><td>${esc(nice(r.r_source))}</td><td>${esc(r.r_description || '')}</td>
          <td>${esc(r.r_reference || '')}</td><td>${esc(r.r_party || '')}</td><td class="num">${orig}</td>
          <td class="num">${plain(Number(r.r_debit))}</td><td class="num">${plain(Number(r.r_credit))}</td><td class="num">${signed(Number(r.r_balance))}</td></tr>`;
      }).join('');
      const openRow = page === 0 && !movement
        ? `<tr><td colspan="9">Opening balance at ${esc(from)}</td><td class="num">${signed(opening)}</td></tr>` : '';
      const closeRow = lastPage
        ? `<tr class="row-root"><td colspan="7">${movement ? `Net for ${esc(from)} to ${esc(to)}` : `Period total and closing balance at ${esc(to)}`}</td>
          <td class="num">${money(a.debit)}</td><td class="num">${money(a.credit)}</td><td class="num">${signed(closing)}</td></tr>` : '';
      const wrap = el('div', 'table-wrap');
      wrap.innerHTML = `<table class="grid"><thead><tr>${th('Date')}${th('Journal')}${th('Source')}${th('Description')}${th('Reference')}${th('Customer / supplier')}
        ${th('Original', 1)}${th(`Debit (${esc(base)})`, 1)}${th(`Credit (${esc(base)})`, 1)}${th('Balance', 1)}</tr></thead><tbody>${openRow}${body}${closeRow}</tbody></table>`;
      wrap.addEventListener('click', (e) => {
        const tr = e.target.closest('tr[data-jno]');
        if (tr) show(journalView(tr.dataset.jno, a.id));
      });
      node.replaceChildren(top, el('p', 'muted', `${period} · Click a line to see its whole journal.`), wrap);
    }

    return load;
  }

  /* ---------- one journal, from a ledger line ---------- */

  function journalView(jno, accountId) {
    return async () => {
      node.replaceChildren(head(backBtn(), el('strong', '', `Journal ${jno}`)), el('p', 'muted', 'Loading...'));
      const { data: j, error } = await supabase.from('journals').select('*')
        .eq('company_id', ctx.companyId).eq('journal_no', jno).maybeSingle();
      if (error || !j) { node.replaceChildren(head(backBtn())); return error ? ui.errorFrom(error, 'Could not load the journal.') : ui.warn(`Journal ${jno} was not found.`); }
      const [{ data: lines, error: le }, { data: accs, error: ae }] = await Promise.all([
        supabase.from('journal_lines').select('*').eq('journal_id', j.id).order('line_no'),
        supabase.from('gl_accounts').select('id, code, name').eq('company_id', ctx.companyId),
      ]);
      if (le || ae) { node.replaceChildren(head(backBtn())); return ui.errorFrom(le || ae, 'Could not load the journal lines.'); }

      const names = new Map(accs.map((x) => [x.id, `${x.code} - ${x.name}`]));
      let td = 0;
      let tc = 0;
      const body = lines.map((l) => {
        const dr = Number(l.base_debit);
        const cr = Number(l.base_credit);
        td += dr;
        tc += cr;
        const orig = l.currency_code === base ? '' : `${esc(l.currency_code)} ${signed(Number(l.trx_debit) - Number(l.trx_credit))}`;
        return `<tr${l.account_id === accountId ? ' class="row-parent"' : ''}><td>${esc(names.get(l.account_id) || '')}</td><td>${esc(l.description || '')}</td>
          <td class="num">${orig}</td><td class="num">${plain(dr)}</td><td class="num">${plain(cr)}</td></tr>`;
      }).join('');
      const wrap = el('div', 'table-wrap');
      wrap.innerHTML = `<table class="grid"><thead><tr>${th('Account')}${th('Description')}${th('Original', 1)}
        ${th(`Debit (${esc(base)})`, 1)}${th(`Credit (${esc(base)})`, 1)}</tr></thead>
        <tbody>${body}<tr class="row-root"><td colspan="3">Total</td><td class="num">${money(td)}</td><td class="num">${money(tc)}</td></tr></tbody></table>`;

      const top = head(backBtn(), el('strong', '', `Journal ${j.journal_no}`), el('span', 'spacer'));
      if (j.source_type === 'manual') top.append(btn('Open in Journals', '', () => window.open(`/pages/journals.html?q=${encodeURIComponent(j.journal_no)}`, '_blank')));
      else if (j.reference) top.append(btn('Find source document', '', () => window.open(`/pages/search.html?q=${encodeURIComponent(j.reference)}`, '_blank')));
      const info = el('p', 'muted', [`${j.journal_date} · ${j.description || ''}`, j.reference ? `Ref ${j.reference}` : '', `Source: ${nice(j.source_type)}`].filter(Boolean).join(' · '));
      node.replaceChildren(top, info, wrap);
    };
  }

  show(summary.length === 1 ? accountView(summary[0]) : accountsView);
  return done;
}
