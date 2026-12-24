/**
 * Trading Journal Module: renders KPIs, filters, auto-logged MM cycles, tags/notes, and CSV export.
 */

let journalEntriesCache = [];

function _formatJournalDuration(sec) {
  const s = Math.max(0, parseInt(sec || 0, 10));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const remS = s % 60;
  if (m < 60) return `${m}m ${remS}s`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return `${h}h ${remM}m`;
}

function _formatJournalTime(isoStr) {
  if (!isoStr) return '--';
  try {
    const d = new Date(isoStr);
    if (isNaN(d.getTime())) return String(isoStr).slice(0, 16);
    const dd = d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short' });
    const tm = d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
    return `${dd}, ${tm}`;
  } catch (_) {
    return String(isoStr).slice(0, 16);
  }
}

function _getJournalFilters() {
  return {
    underlying: document.getElementById('jrSelUnderlying')?.value || 'ALL',
    account: document.getElementById('jrSelAccount')?.value || 'ALL',
    outcome: document.getElementById('jrSelOutcome')?.value || 'ALL',
    from: document.getElementById('jrInpFrom')?.value || '',
    to: document.getElementById('jrInpTo')?.value || '',
    search: (document.getElementById('jrInpSearch')?.value || '').trim()
  };
}

async function loadTradingJournal() {
  const tbody = document.getElementById('jrTbody');
  try {
    const filters = _getJournalFilters();
    const res = await ApiService.getJournal(filters);
    if (!res || !res.success) {
      if (tbody) tbody.innerHTML = `<tr><td colspan="10" style="text-align:center; padding:24px; color:#ef4444;">Failed to load journal: ${res?.error || 'Unknown error'}</td></tr>`;
      return;
    }

    journalEntriesCache = res.entries || [];
    const s = res.summary || {};

    const elTotal = document.getElementById('jrKpiTotal');
    const elWinRate = document.getElementById('jrKpiWinRate');
    const elNetPnl = document.getElementById('jrKpiNetPnl');
    const elAvgHold = document.getElementById('jrKpiAvgHold');
    const elPf = document.getElementById('jrKpiProfitFactor');

    if (elTotal) elTotal.textContent = s.total_trades ?? 0;
    if (elWinRate) elWinRate.textContent = `${Number(s.win_rate_pct || 0).toFixed(1)}%`;
    if (elNetPnl) {
      const usd = Number(s.net_pnl_usd || 0);
      const inr = Number(s.net_pnl_inr || 0);
      const sign = usd >= 0 ? '+' : '';
      elNetPnl.textContent = `${sign}$${usd.toFixed(4)} (${sign}₹${inr.toFixed(2)})`;
      elNetPnl.style.color = usd >= 0 ? '#10b981' : '#f43f5e';
    }
    if (elAvgHold) elAvgHold.textContent = _formatJournalDuration(s.avg_hold_sec || 0);
    if (elPf) elPf.textContent = Number(s.profit_factor || 0).toFixed(2);

    renderTradingJournalTable(journalEntriesCache);
  } catch (err) {
    if (tbody) tbody.innerHTML = `<tr><td colspan="10" style="text-align:center; padding:24px; color:#ef4444;">Error loading journal: ${err.message}</td></tr>`;
  }
}

function renderTradingJournalTable(entries) {
  const tbody = document.getElementById('jrTbody');
  if (!tbody) return;
  if (!entries || entries.length === 0) {
    tbody.innerHTML = `<tr><td colspan="10" style="text-align:center; padding:28px; color:var(--text-muted);">No journal entries match the selected filters yet.</td></tr>`;
    return;
  }

  tbody.innerHTML = entries.map(e => {
    const usd = Number(e.realized_pnl_usd || 0);
    const inr = Number(e.realized_pnl_inr || 0);
    const pnlCls = usd > 0 ? 'text-green' : (usd < 0 ? 'text-red' : 'text-muted');
    const sign = usd > 0 ? '+' : '';
    const tid = String(e.trade_id || '');
    const shortTid = tid.includes('_') ? tid.split('_').pop() : tid.slice(-6);
    const mmLabel = shortTid ? `MM-${shortTid}` : '--';
    const outcomeBadge = e.outcome === 'PROFIT'
      ? `<span style="background:rgba(16,185,129,0.18); color:#34d399; border:1px solid rgba(16,185,129,0.35); padding:2px 7px; border-radius:4px; font-size:0.7rem; font-weight:700;">PROFIT</span>`
      : e.outcome === 'COST_FLOOR'
        ? `<span style="background:rgba(245,158,11,0.18); color:#fbbf24; border:1px solid rgba(245,158,11,0.35); padding:2px 7px; border-radius:4px; font-size:0.7rem; font-weight:700;">COST FLOOR</span>`
        : e.outcome === 'LOSS'
          ? `<span style="background:rgba(239,68,68,0.18); color:#f87171; border:1px solid rgba(239,68,68,0.35); padding:2px 7px; border-radius:4px; font-size:0.7rem; font-weight:700;">LOSS</span>`
          : `<span style="background:rgba(148,163,184,0.15); color:#94a3b8; border:1px solid rgba(148,163,184,0.25); padding:2px 7px; border-radius:4px; font-size:0.7rem; font-weight:700;">${e.outcome || 'CANCELLED'}</span>`;

    return `
      <tr>
        <td style="font-size:0.76rem; color:#94a3b8; white-space:nowrap;">${_formatJournalTime(e.closed_at || e.created_at)}</td>
        <td><button type="button" onclick="if(typeof openLiveLogsForTrade==='function')openLiveLogsForTrade('${tid}')" title="View logs for ${tid}" style="background:rgba(168,85,247,0.15); color:#c084fc; border:1px solid rgba(168,85,247,0.35); border-radius:4px; padding:2px 6px; font-family:monospace; font-size:0.73rem; font-weight:700; cursor:pointer;">${mmLabel}</button></td>
        <td class="font-mono" style="font-weight:700; font-size:0.78rem;">${e.symbol || '--'}</td>
        <td class="text-center"><span style="font-size:0.72rem; font-weight:700; color:#cbd5e1;">${e.account || 'SUB'}</span></td>
        <td class="text-right mono-num">${e.buy_qty || 0} / ${e.sell_qty || 0}</td>
        <td class="text-right mono-num">$${Number(e.avg_buy || 0).toFixed(2)}</td>
        <td class="text-right mono-num">$${Number(e.avg_sell || 0).toFixed(2)}</td>
        <td class="text-center mono-num" style="font-size:0.76rem; color:#94a3b8;">${_formatJournalDuration(e.hold_sec || 0)}</td>
        <td class="text-right mono-num ${pnlCls}" style="font-weight:700; white-space:nowrap;">${sign}$${usd.toFixed(4)} <span style="font-size:0.72rem; opacity:0.85;">(${sign}₹${inr.toFixed(2)})</span></td>
        <td class="text-center">${outcomeBadge}</td>
      </tr>
    `;
  }).join('');
}

async function saveJournalEntryNote(tradeId) {
  const tag = document.getElementById(`jrTag_${tradeId}`)?.value ?? '';
  const notes = document.getElementById(`jrNote_${tradeId}`)?.value ?? '';
  try {
    const res = await ApiService.saveJournalNote(tradeId, tag, notes);
    if (res && res.success) {
      if (typeof showToast === 'function') showToast('Journal note saved', 'success');
    } else if (typeof showToast === 'function') {
      showToast(`Failed to save note: ${res?.error || 'Unknown error'}`, 'error');
    }
  } catch (err) {
    if (typeof showToast === 'function') showToast(`Error: ${err.message}`, 'error');
  }
}

function exportTradingJournalCsv() {
  const url = ApiService.getJournalExportUrl(_getJournalFilters());
  window.open(url, '_blank');
}

window.loadTradingJournal = loadTradingJournal;
window.saveJournalEntryNote = saveJournalEntryNote;
window.exportTradingJournalCsv = exportTradingJournalCsv;
