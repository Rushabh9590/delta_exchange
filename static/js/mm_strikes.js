/**
 * ==============================================================================
 * DELTA EXCHANGE - MARKET MAKING STRIKE SELECTION CONTROLLER
 * Live WebSocket Tick-by-Tick Evaluation, Real-time Subscriptions, 1-Click Multi-Leg
 * ==============================================================================
 */

let mmCurrentUnderlying = 'ALL';
let mmSelectedExpiry = 'ALL';
let mmLastData = null;
let mmOnlyQualified = true;
let mmSearchTerm = '';
let mmIsLoading = false;
let mmQualifiedSymbolsOrder = [];
let mmStrikesSymbolMap = new Map();

window.profileLotSizeBtc = 1;
window.profileLotSizeEth = 1;

/**
 * Initializes the Market Making Strike Selection module on page load
 */
async function initMarketMakingModule() {
  // Restore saved criteria from localStorage if available
  try {
    const savedBid = localStorage.getItem('mm_filter_min_bid');
    const savedTicks = localStorage.getItem('mm_filter_min_ticks');
    const savedEdge = localStorage.getItem('mm_filter_min_edge');
    const savedOiBtc = localStorage.getItem('mm_filter_min_oi_btc');
    const savedOiEth = localStorage.getItem('mm_filter_min_oi_eth');
    const savedUnderlying = localStorage.getItem('mm_filter_underlying');

    if (savedUnderlying && ['ALL', 'BTC', 'ETH'].includes(savedUnderlying.toUpperCase())) {
      mmCurrentUnderlying = savedUnderlying.toUpperCase();
    }

    mmOnlyQualified = true;

    if (savedBid !== null) {
      const inp = document.getElementById('mmInpMinBid');
      if (inp) inp.value = savedBid;
    }
    if (savedTicks !== null) {
      const inp = document.getElementById('mmInpMinTicks');
      if (inp) inp.value = savedTicks;
    }
    if (savedEdge !== null) {
      const inp = document.getElementById('mmInpMinEdge');
      if (inp) inp.value = savedEdge;
    }
    if (savedOiBtc !== null) {
      const inp = document.getElementById('mmInpMinOiBtc');
      if (inp) inp.value = savedOiBtc;
    }
    if (savedOiEth !== null) {
      const inp = document.getElementById('mmInpMinOiEth');
      if (inp) inp.value = savedOiEth;
    }
  } catch (e) { }

  try {
    const res = await ApiService.getMarketMakingConfig();
    if (res && res.success && res.config) {
      const cfg = res.config;
      const syncField = (id, lsKey, val, allowZero = false) => {
        if (val === undefined || val === null) return false;
        if (!allowZero && !(val > 0)) return false;
        const inp = document.getElementById(id);
        const valStr = String(val);
        let changed = false;
        if (inp && document.activeElement !== inp && inp.value !== valStr) {
          inp.value = valStr;
          changed = true;
        }
        try { localStorage.setItem(lsKey, valStr); } catch (e) { }
        return changed;
      };

      let anyChanged = false;
      anyChanged = syncField('mmInpMinBid', 'mm_filter_min_bid', cfg.min_bid_price, true) || anyChanged;
      anyChanged = syncField('mmInpMinTicks', 'mm_filter_min_ticks', cfg.min_spread_ticks, true) || anyChanged;
      anyChanged = syncField('mmInpMinEdge', 'mm_filter_min_edge', cfg.min_net_edge_pct, true) || anyChanged;
      anyChanged = syncField('mmInpMinOiBtc', 'mm_filter_min_oi_btc', cfg.min_oi_btc, true) || anyChanged;
      anyChanged = syncField('mmInpMinOiEth', 'mm_filter_min_oi_eth', cfg.min_oi_eth, true) || anyChanged;

      if (cfg.underlying && !mmCurrentUnderlying) {
        mmCurrentUnderlying = cfg.underlying;
      }

      if (anyChanged && mmLastData && Array.isArray(mmLastData.all_strikes) && typeof getActiveMmCriteria === 'function' && typeof evaluateMmItemCriteria === 'function') {
        const criteria = getActiveMmCriteria();
        mmLastData.all_strikes.forEach(item => evaluateMmItemCriteria(item, criteria));
        mmLastData.qualified_strikes = typeof getStableQualifiedStrikes === 'function'
          ? getStableQualifiedStrikes()
          : mmLastData.all_strikes.filter(x => x.qualified);
        if (mmLastData.summary) {
          mmLastData.summary.total_qualified = mmLastData.qualified_strikes.length;
        }
        if (typeof renderMarketMakingView === 'function') {
          renderMarketMakingView(mmLastData, false);
        }
      }
    }

    // Load User Profile Settings (BTC & ETH lot sizes + Telegram alerts)
    try {
      const profRes = await ApiService.getProfileSettings();
      if (profRes && profRes.success) {
        window.profileLotSizeBtc = profRes.lot_size_btc || 1;
        window.profileLotSizeEth = profRes.lot_size_eth || 1;
        window.profileCostToCostTicks = (profRes.cost_to_cost_ticks !== undefined && profRes.cost_to_cost_ticks !== null) ? profRes.cost_to_cost_ticks : 2;
        window.profileSizingMode = profRes.sizing_mode || 'fixed_lot';
        window.profileFixedAmountInr = profRes.fixed_amount_inr || 100;
        window.profileUsdInrRate = profRes.usd_to_inr_rate || window.usdToInrRate || 85;

        const inpBtc = document.getElementById('profileLotSizeBtc');
        const inpEth = document.getElementById('profileLotSizeEth');
        const inpC2c = document.getElementById('profileCostToCostTicks');
        const selMode = document.getElementById('profileSizingMode');
        const inpAmt = document.getElementById('profileFixedAmountInr');
        if (inpBtc) inpBtc.value = window.profileLotSizeBtc;
        if (inpEth) inpEth.value = window.profileLotSizeEth;
        if (inpC2c) inpC2c.value = window.profileCostToCostTicks;
        if (selMode) selMode.value = window.profileSizingMode;
        if (inpAmt) inpAmt.value = window.profileFixedAmountInr;
        const chkMc = document.getElementById('profileMarkCapEnabled');
        const inpMc = document.getElementById('profileMarkCapPct');
        if (chkMc) chkMc.checked = profRes.mark_cap_enabled !== false;
        if (inpMc && profRes.buy_mark_cap_pct) inpMc.value = Math.round(profRes.buy_mark_cap_pct * 100);
        const chkEg = document.getElementById('profileEdgeGuardEnabled');
        const inpEp = document.getElementById('profileEdgePausePct');
        const inpEr = document.getElementById('profileEdgeResumePct');
        if (chkEg) chkEg.checked = profRes.edge_guard_enabled !== false;
        if (inpEp && profRes.edge_pause_pct !== undefined) inpEp.value = profRes.edge_pause_pct;
        if (inpEr && profRes.edge_resume_pct !== undefined) inpEr.value = profRes.edge_resume_pct;
        const chkTg = document.getElementById('profileTickGuardEnabled');
        const inpTp = document.getElementById('profileTickPauseTicks');
        const inpTr = document.getElementById('profileTickResumeTicks');
        if (chkTg) chkTg.checked = profRes.tick_guard_enabled !== false;
        if (inpTp && profRes.tick_pause_ticks !== undefined) inpTp.value = profRes.tick_pause_ticks;
        if (inpTr && profRes.tick_resume_ticks !== undefined) inpTr.value = profRes.tick_resume_ticks;
        _applyAutoSettingsToInputs(profRes);
        if (typeof onProfileSizingModeChange === 'function') onProfileSizingModeChange();
        if (typeof onProfileAutoSizingModeChange === 'function') onProfileAutoSizingModeChange();
        if (typeof pollAutoTradeStatus === 'function') pollAutoTradeStatus();

        if (typeof renderMmTableRows === 'function') {
          renderMmTableRows();
        }

        const tgCfg = profRes.telegram;
        if (tgCfg) {
          const inpSec = document.getElementById('mmInpTgSec');
          if (inpSec && tgCfg.notify_secs !== undefined) {
            inpSec.value = tgCfg.notify_secs;
          }
          const chkTg = document.getElementById('mmChkTgEnabled');
          if (chkTg && tgCfg.enabled !== undefined) {
            chkTg.checked = tgCfg.enabled;
          }
          updateTgStatusBadges(tgCfg);
        }
      }
    } catch (e) {
      console.warn('[MM] Could not load User Profile settings:', e);
    }
  } catch (e) {
    console.warn('[MM] Could not load default config:', e);
  }
}

/**
 * Fetches initial contract definitions for underlying and expiry,
 * and immediately subscribes all option contracts to the live WebSocket stream.
 */
async function loadMarketMakingStrikes(underlying = null, expiry = null, isBackground = false) {
  if (isBackground && mmIsLoading) return;
  if (underlying) {
    const cleanAsset = underlying.toUpperCase();
    mmCurrentUnderlying = ['ALL', 'BTC', 'ETH'].includes(cleanAsset) ? cleanAsset : 'ALL';
  } else if (!['ALL', 'BTC', 'ETH'].includes(mmCurrentUnderlying)) {
    mmCurrentUnderlying = 'ALL';
  }
  if (expiry !== null && expiry !== undefined && String(expiry).trim() !== '') {
    mmSelectedExpiry = expiry;
  } else {
    mmSelectedExpiry = 'ALL';
  }

  const rawBid = (document.getElementById('mmInpMinBid')?.value ?? '').trim();
  const rawTicks = (document.getElementById('mmInpMinTicks')?.value ?? '').trim();
  const rawEdge = (document.getElementById('mmInpMinEdge')?.value ?? '').trim();
  const rawOiBtc = (document.getElementById('mmInpMinOiBtc')?.value ?? '').trim();
  const rawOiEth = (document.getElementById('mmInpMinOiEth')?.value ?? '').trim();

  const minBid = rawBid === '' ? '0' : rawBid;
  const minTicks = rawTicks === '' ? '0' : rawTicks;
  const minEdge = rawEdge === '' ? '-999999' : rawEdge;
  const minOiBtc = rawOiBtc === '' ? '0' : rawOiBtc;
  const minOiEth = rawOiEth === '' ? '0' : rawOiEth;

  // Visual button states
  document.querySelectorAll('.mm-asset-btn').forEach(btn => {
    btn.classList.toggle('active', btn.getAttribute('data-asset') === mmCurrentUnderlying);
  });

  if (window.mmAutoTradeEnabled && typeof syncAutoTradeFiltersIfEnabled === 'function') {
    syncAutoTradeFiltersIfEnabled();
  }

  const cacheKey = `mm_strikes_cache_${mmCurrentUnderlying}_${mmSelectedExpiry}`;
  const tbody = document.getElementById('mmTbody');
  if (!mmLastData && !isBackground) {
    let restoredFromCache = false;
    try {
      const rawCache = sessionStorage.getItem(cacheKey);
      if (rawCache) {
        const cachedData = JSON.parse(rawCache);
        if (cachedData && cachedData.success && Array.isArray(cachedData.all_strikes) && cachedData.all_strikes.length > 0) {
          mmLastData = cachedData;
          mmStrikesSymbolMap.clear();
          const cacheNow = Date.now();
          cachedData.all_strikes.forEach(item => {
            if (!item.last_tick_time) item.last_tick_time = cacheNow;
            if (item.symbol) mmStrikesSymbolMap.set(item.symbol.toUpperCase(), item);
          });
          if (typeof getActiveMmCriteria === 'function' && typeof evaluateMmItemCriteria === 'function') {
            const criteria = getActiveMmCriteria();
            cachedData.all_strikes.forEach(item => evaluateMmItemCriteria(item, criteria));
          }
          mmQualifiedSymbolsOrder = (cachedData.qualified_strikes || []).map(x => x.symbol);
          renderMarketMakingView(cachedData, false);
          subscribeAllMmOptionSymbols(cachedData.all_strikes);
          restoredFromCache = true;
        }
      }
    } catch (e) { }
    if (!restoredFromCache && tbody) {
      tbody.innerHTML = `<tr><td colspan="13" style="text-align:center; padding:32px; color:var(--text-muted);"><span class="spinner"></span> Loading & subscribing to live WebSocket options stream for ${mmCurrentUnderlying}...</td></tr>`;
    }
  }

  mmIsLoading = true;
  try {
    const data = await ApiService.getMarketMakingStrikes({
      underlying: mmCurrentUnderlying,
      expiry: mmSelectedExpiry,
      min_bid: minBid,
      min_ticks: minTicks,
      min_edge: minEdge,
      min_oi_btc: minOiBtc,
      min_oi_eth: minOiEth
    });

    if (data && data.success) {
      mmLastData = data;
      mmStrikesSymbolMap.clear();
      const initNow = Date.now();
      (data.all_strikes || []).forEach(item => {
        if (!item.last_tick_time) item.last_tick_time = initNow;
        if (item.symbol) mmStrikesSymbolMap.set(item.symbol.toUpperCase(), item);
      });
      mmSelectedExpiry = data.selected_expiry || 'ALL';
      const incomingQualSyms = (data.qualified_strikes || []).map(x => x.symbol);
      incomingQualSyms.forEach(sym => {
        if (!mmQualifiedSymbolsOrder.includes(sym)) {
          mmQualifiedSymbolsOrder.push(sym);
        }
      });
      mmQualifiedSymbolsOrder = mmQualifiedSymbolsOrder.filter(sym => incomingQualSyms.includes(sym));
      renderMarketMakingView(data, isBackground);

      // Subscribe all option symbols to the Delta WebSocket tick stream
      subscribeAllMmOptionSymbols(data.all_strikes || []);
      try {
        sessionStorage.setItem(cacheKey, JSON.stringify(data));
      } catch (e) { }
    } else {
      if (tbody && !mmLastData && !isBackground) {
        tbody.innerHTML = `<tr><td colspan="13" style="text-align:center; padding:32px; color:var(--red);">Failed to load strike data: ${data?.error || 'Unknown error'}<br><button type="button" class="btn btn-sm btn-primary mt-2" onclick="loadMarketMakingStrikes('${mmCurrentUnderlying}', '${mmSelectedExpiry}')">🔄 Retry Now</button></td></tr>`;
      } else {
        console.warn('[MM Strikes] Sync notice:', data?.error);
      }
    }
  } catch (err) {
    if (tbody && !mmLastData && !isBackground) {
      tbody.innerHTML = `<tr><td colspan="13" style="text-align:center; padding:32px; color:var(--red);">Error connecting to API: ${err.message}<br><button type="button" class="btn btn-sm btn-primary mt-2" onclick="loadMarketMakingStrikes('${mmCurrentUnderlying}', '${mmSelectedExpiry}')">🔄 Retry Now</button></td></tr>`;
    } else {
      console.warn('[MM Strikes] Transient connection error:', err.message);
    }
  } finally {
    mmIsLoading = false;
  }
}

/**
 * Subscribes all option contracts for current expiry to the live WebSocket stream
 */
function subscribeAllMmOptionSymbols(strikesList) {
  if (!strikesList || strikesList.length === 0) return;
  const prioritized = [];
  const seen = new Set();

  // 1. Prioritize qualified strikes & active trades first
  strikesList.forEach(item => {
    if (!item || !item.symbol) return;
    const symU = item.symbol.toUpperCase();
    const inTrade = typeof getActiveTradeOrPositionForSymbol === 'function' && !!getActiveTradeOrPositionForSymbol(symU);
    if ((item.qualified || inTrade) && !seen.has(symU)) {
      seen.add(symU);
      prioritized.push(symU);
    }
  });

  // 2. Subscribe all remaining strikes (no cap)
  strikesList.forEach(item => {
    if (!item || !item.symbol) return;
    const symU = item.symbol.toUpperCase();
    if (!seen.has(symU)) {
      seen.add(symU);
      prioritized.push(symU);
    }
  });

  if (prioritized.length > 0 && typeof addSubscribedSymbols === 'function') {
    addSubscribedSymbols(prioritized, { skipMarkPrice: true });
    console.log(`[MM WS SUB] Subscribed to ${prioritized.length} option symbols across BTC/ETH sockets for ${mmCurrentUnderlying} ${mmSelectedExpiry}`);
  }
}

/**
 * Renders the Market Making table and summary metric statistics
 */
function renderMarketMakingView(data, isBackground = false) {
  if (!data) return;

  const summary = data.summary || {};

  // Update Summary Metric Cards
  const elScanned = document.getElementById('mmStatScanned');
  if (elScanned) elScanned.textContent = summary.total_scanned || 0;

  const elQual = document.getElementById('mmStatQualified');
  if (elQual) {
    const count = summary.total_qualified || 0;
    elQual.textContent = count;
    elQual.className = `mm-stat-val ${count > 0 ? 'text-green' : 'text-muted'}`;
  }

  const elMaxTicks = document.getElementById('mmStatMaxTicks');
  if (elMaxTicks) {
    elMaxTicks.textContent = (summary.max_spread_ticks || 0).toFixed(1);
  }

  const elMaxEdge = document.getElementById('mmStatMaxEdge');
  if (elMaxEdge) {
    elMaxEdge.textContent = `${(summary.max_net_edge_pct || 0).toFixed(1)}%`;
  }

  // Badges (Drawer and Top Nav)
  const qCount = summary.total_qualified || 0;
  const elNavBadge = document.getElementById('navMmBadge');
  if (elNavBadge) elNavBadge.textContent = `${qCount} Opps`;
  const elDrawerBadge = document.getElementById('drawerMmBadge');
  if (elDrawerBadge) elDrawerBadge.textContent = `${qCount} Opps`;

  // Render or Reconcile Table
  const tbody = document.getElementById('mmTbody');
  const needsFullRender = !isBackground || !tbody || tbody.children.length === 0 || tbody.querySelector('td[colspan]');
  if (needsFullRender) {
    renderMmTableRows();
  } else {
    reconcileMmTableRows();
  }
}

/**
 * Returns user criteria thresholds from input elements (empty input = null / no filter)
 */
function getActiveMmCriteria() {
  const rawBid = (document.getElementById('mmInpMinBid')?.value ?? '').trim();
  const rawTicks = (document.getElementById('mmInpMinTicks')?.value ?? '').trim();
  const rawEdge = (document.getElementById('mmInpMinEdge')?.value ?? '').trim();
  const rawOiBtc = (document.getElementById('mmInpMinOiBtc')?.value ?? '').trim();
  const rawOiEth = (document.getElementById('mmInpMinOiEth')?.value ?? '').trim();

  const minBidVal = rawBid === '' ? null : parseFloat(rawBid);
  const minTicksVal = rawTicks === '' ? null : parseFloat(rawTicks);
  const minEdgeVal = rawEdge === '' ? null : parseFloat(rawEdge);
  const minOiBtcVal = rawOiBtc === '' ? null : parseFloat(rawOiBtc);
  const minOiEthVal = rawOiEth === '' ? null : parseFloat(rawOiEth);

  return {
    min_bid_price: (minBidVal !== null && !isNaN(minBidVal)) ? minBidVal : null,
    min_spread_ticks: (minTicksVal !== null && !isNaN(minTicksVal)) ? minTicksVal : null,
    min_net_edge_pct: (minEdgeVal !== null && !isNaN(minEdgeVal)) ? minEdgeVal : null,
    min_oi_btc: (minOiBtcVal !== null && !isNaN(minOiBtcVal)) ? minOiBtcVal : null,
    min_oi_eth: (minOiEthVal !== null && !isNaN(minOiEthVal)) ? minOiEthVal : null
  };
}

/**
 * Evaluates a single strike item against the active filter criteria
 */
function evaluateMmItemCriteria(item, criteria) {
  const isEth = (item.underlying === 'ETH') || (item.symbol && item.symbol.includes('ETH'));
  const tick = item.tick_size ? item.tick_size : (isEth ? 0.01 : 0.1);
  const bid = item.bid || 0;
  const ask = item.ask || 0;
  const oiVal = Number(item.open_interest !== undefined ? item.open_interest : (item.oi_value || 0)) || 0;
  const minOiThreshold = isEth ? criteria.min_oi_eth : criteria.min_oi_btc;

  if (bid > 0 && ask > 0 && ask >= bid) {
    item.spread = ask - bid;
    item.mid_price = (bid + ask) / 2.0;
    item.net_edge = item.spread - (2.0 * tick);
    item.net_edge_pct = item.mid_price > 0 ? (item.net_edge / item.mid_price * 100.0) : 0.0;
    item.spread_ticks = tick > 0 ? (item.spread / tick) : 0.0;

    const reasons = [];
    if (item.oi_reduce_only_mode) reasons.push("Delta Exchange Max OI Breached (Reduce-Only Mode)");
    if (criteria.min_bid_price !== null && bid < criteria.min_bid_price) reasons.push(`Bid ${bid.toFixed(2)} < ${criteria.min_bid_price}`);
    if (criteria.min_spread_ticks !== null && item.spread_ticks < criteria.min_spread_ticks) reasons.push(`Spread Ticks < ${criteria.min_spread_ticks}`);
    if (criteria.min_net_edge_pct !== null && item.net_edge_pct < criteria.min_net_edge_pct) reasons.push(`Net Edge % < ${criteria.min_net_edge_pct}%`);
    if (minOiThreshold !== null && minOiThreshold > 0 && oiVal < minOiThreshold) reasons.push(`${isEth ? 'ETH' : 'BTC'} OI ${oiVal.toFixed(2)} < ${minOiThreshold}`);

    item.qualified = (reasons.length === 0);
    item.reasons_failed = reasons;
  } else {
    item.spread = 0;
    item.mid_price = 0;
    item.net_edge = 0;
    item.net_edge_pct = 0;
    item.spread_ticks = 0;
    item.qualified = false;
    item.reasons_failed = ['No valid bid/ask quotes'];
  }
}

/**
 * Toggles whether only qualified strikes are displayed
 */
function toggleMmOnlyQualified(isChecked) {
  mmOnlyQualified = !!isChecked;
  try {
    localStorage.setItem('mm_filter_only_qual', mmOnlyQualified ? 'true' : 'false');
  } catch (e) { }
  renderMmTableRows();
}

/**
 * Returns qualified strikes preserving arrival order (oldest at top, newly qualified appended at bottom)
 */
function getStableQualifiedStrikes() {
  if (!mmLastData || !mmLastData.all_strikes) return [];
  const qualMap = new Map();
  mmLastData.all_strikes.forEach(x => {
    if (x.qualified) qualMap.set(x.symbol, x);
  });

  const stableList = [];
  mmQualifiedSymbolsOrder.forEach(sym => {
    if (qualMap.has(sym)) {
      stableList.push(qualMap.get(sym));
      qualMap.delete(sym);
    }
  });

  // Any newly qualified strikes not yet in order: append at the bottom
  qualMap.forEach(item => {
    stableList.push(item);
    mmQualifiedSymbolsOrder.push(item.symbol);
  });

  return stableList;
}

/**
 * Determines which strikes should be displayed based on filters and search
 */
function getStrikesToDisplay() {
  if (!mmLastData) return [];
  mmOnlyQualified = true;

  const all = mmLastData.all_strikes || [];
  const qual = getStableQualifiedStrikes();

  // If user entered a search query, search all strikes so they can find ANY strike (like 81800)
  if (mmSearchTerm && mmSearchTerm.trim()) {
    const term = mmSearchTerm.trim().toLowerCase();
    const allMatches = all.filter(item => {
      const sym = (item.symbol || '').toLowerCase();
      const st = String(item.strike || '');
      return sym.includes(term) || st.includes(term);
    });

    if (!mmOnlyQualified) return allMatches;

    // In 'Show Only Qualified' mode:
    // If any qualified strikes match, show them;
    // If NO qualified strikes match the query (e.g. searching 81800 before it qualifies),
    // display all matching strikes with their status/reasons so the user can see exact live values!
    const qualMatches = allMatches.filter(x => x.qualified);
    return qualMatches.length > 0 ? qualMatches : allMatches;
  }

  return mmOnlyQualified ? qual : all;
}

/**
 * Renders individual table rows based on filters and search
 */
function renderMmTableRows() {
  if (!mmLastData) return;

  const tbody = document.getElementById('mmTbody');
  if (!tbody) return;

  const filtered = getStrikesToDisplay();

  if (filtered.length === 0) {
    tbody.innerHTML = `
      <tr>
        <td colspan="13" style="text-align: center; padding: 40px; color: var(--text-muted);">
          <div style="font-size: 1rem; margin-bottom: 6px;">No market making strikes match the selected criteria.</div>
          <div style="font-size: 0.78rem;">Try lowering the Min Net Edge % or Min Spread Ticks, or uncheck "Show Only Qualified".</div>
        </td>
      </tr>
    `;
    return;
  }

  let html = '';
  filtered.forEach(item => {
    html += buildMmRowHtml(item);
  });

  tbody.innerHTML = html;
}

/**
 * Smoothly reconciles the table DOM during background updates:
 * - Appends newly qualified strikes seamlessly without reload
 * - Removes strikes that no longer match criteria
 * - In-place updates prices, edges, badges, and action buttons without flicker
 */
function reconcileMmTableRows() {
  const tbody = document.getElementById('mmTbody');
  if (!tbody) return;

  const targetList = getStrikesToDisplay();
  const hasPlaceholder = tbody.children.length === 0 || tbody.querySelector('td[colspan]');

  if (hasPlaceholder) {
    renderMmTableRows();
    return;
  }

  if (targetList.length === 0) {
    renderMmTableRows();
    return;
  }

  // Target symbols map
  const targetMap = new Map();
  targetList.forEach(item => {
    if (item && item.symbol) {
      targetMap.set(item.symbol.toUpperCase(), item);
    }
  });

  // 1. Remove rows no longer in target list
  const domRows = Array.from(tbody.querySelectorAll('tr[id^="mmRow_"]'));
  domRows.forEach(row => {
    const sym = (row.getAttribute('data-symbol') || '').toUpperCase();
    if (sym && !targetMap.has(sym)) {
      row.remove();
    }
  });

  // 2. Add newly qualified / matching rows or update existing rows in-place
  targetList.forEach(item => {
    if (!item || !item.symbol) return;
    const sym = item.symbol.toUpperCase();
    const existingRow = document.getElementById(`mmRow_${sym}`);
    if (!existingRow) {
      // Newly qualified strike! Append to table
      tbody.insertAdjacentHTML('beforeend', buildMmRowHtml(item));
    } else {
      // Existing row: update in-place
      updateMmRowInPlace(item, sym, existingRow);
    }
  });
}

/**
 * Checks if a strike symbol has an active MM trade cycle OR an open position
 * to avoid duplicate trading.
 */
function getActiveTradeOrPositionForSymbol(symbol) {
  if (!symbol) return null;
  const sym = String(symbol).toUpperCase().trim();

  // 1. Check active 1-Lot MM Trade Cycles
  if (Array.isArray(mmActiveTradesCache)) {
    const activeMm = mmActiveTradesCache.find(t =>
      t && t.symbol && t.symbol.toUpperCase().trim() === sym &&
      t.is_running && !['COMPLETED_PROFIT', 'COMPLETED_COST', 'CANCELLED', 'ERROR'].includes(t.state)
    );
    if (activeMm) {
      let stateLabel = 'IN TRADE';
      const totSz = activeMm.total_size || activeMm.size || 1;
      const bFill = activeMm.buy_filled_qty || 0;
      const sFill = activeMm.sell_filled_qty || 0;

      if (activeMm.state === 'DUAL_ACTIVE') stateLabel = `DUAL B:${bFill}/${totSz} S:${sFill}`;
      else if (activeMm.state === 'BUY_PARTIAL') stateLabel = `BUY ${bFill}/${totSz}`;
      else if (activeMm.state === 'BUY_OPEN' || activeMm.state === 'PLACING_BUY') stateLabel = 'BUY PEG';
      else if (activeMm.state === 'BUY_FILLED') stateLabel = 'BUY FILLED';
      else if (activeMm.state === 'SELL_PARTIAL') stateLabel = `SELL ${sFill}/${activeMm.size || totSz}`;
      else if (activeMm.state === 'SELL_OPEN' || activeMm.state === 'PLACING_SELL') stateLabel = 'SELL PEG';
      else if (activeMm.state === 'WAITING_COST_TO_COST') stateLabel = 'COST-TO-COST';
      return {
        type: 'mm',
        trade: activeMm,
        label: stateLabel,
        desc: `Active MM Trade Cycle (${stateLabel}) running on ${activeMm.symbol}`
      };
    }
  }

  // 2. Check open positions on account
  if (typeof currentPositions !== 'undefined' && Array.isArray(currentPositions)) {
    const openPos = currentPositions.find(p => {
      const pSym = (p.symbol || p.product_symbol || (p.product && p.product.symbol) || '').toUpperCase().trim();
      const size = Math.abs(parseFloat(p.size || p.contracts || 0));
      return pSym === sym && size > 0;
    });
    if (openPos) {
      const side = parseFloat(openPos.size) > 0 ? 'LONG' : 'SHORT';
      return {
        type: 'position',
        position: openPos,
        label: `OPEN ${side}`,
        desc: `Open ${side} position (${Math.abs(openPos.size)} contracts) on ${sym}`
      };
    }
  }

  return null;
}

let _lastInTradeClickTs = 0;
let _lastInTradeClickSym = '';

/**
 * Click handler when clicking an 'IN TRADE' button on a strike that is already trading.
 * Smoothly scrolls to the active trade card and informs user that duplicates are blocked.
 */
function handleActiveTradeBtnClick(symbol) {
  const now = Date.now();
  if (_lastInTradeClickSym === symbol && (now - _lastInTradeClickTs) < 800) {
    return; // Prevent duplicate rapid clicks or bubbled events
  }
  _lastInTradeClickTs = now;
  _lastInTradeClickSym = symbol;

  const panel = document.getElementById('mmActiveTradesPanel');
  if (panel && panel.style.display !== 'none') {
    panel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    const symClean = String(symbol || '').toUpperCase().trim();
    const cards = panel.querySelectorAll('.mm-trade-card');
    let matchedCard = null;
    cards.forEach(c => {
      const symEl = c.querySelector('.mm-trade-symbol');
      if (symEl && symEl.textContent.trim().toUpperCase() === symClean) {
        matchedCard = c;
      }
    });
    const target = matchedCard || panel;
    target.classList.add('highlight-pulse');
    setTimeout(() => target.classList.remove('highlight-pulse'), 1800);
  }
  if (typeof showToast === 'function') {
    showToast(`⚡ ${symbol} is already active in a live MM trade cycle! Duplicate trade prevented.`, 'info');
  }
}

/**
 * Resolves the dynamic lot size label for action buttons based on user profile settings (.env)
 */
function getMmOrderLotSize(symbol, priceUsd = null) {
  const symU = (symbol || '').toUpperCase();
  const isBtc = symU.includes('BTC');
  if (window.profileSizingMode === 'fixed_amount') {
    let px = (priceUsd !== null && priceUsd !== undefined && !isNaN(priceUsd)) ? Number(priceUsd) : 0;
    if (!(px > 0) && typeof mmStrikesSymbolMap !== 'undefined') {
      const item = mmStrikesSymbolMap.get(symU);
      if (item) {
        const tick = Number(item.tick_size) || (isBtc ? 0.1 : 0.01);
        const bid = Number(item.bid) || 0;
        const ask = Number(item.ask) || 0;
        if (bid > 0) {
          px = (ask > 0 && (bid + tick) < ask) ? (bid + tick) : bid;
        } else {
          px = Number(item.mid_price) || Number(item.mark_price) || 0;
        }
      }
    }
    if (px > 0) {
      const cv = isBtc ? 0.001 : 0.01;
      const rate = Math.max(1, Number(window.profileUsdInrRate || window.usdToInrRate || 85));
      const amtInr = Math.max(1, Number(window.profileFixedAmountInr || 100));
      const targetUsd = amtInr / rate;
      return Math.max(1, Math.floor(targetUsd / (px * cv)));
    }
  }
  return isBtc ? (window.profileLotSizeBtc || 1) : (window.profileLotSizeEth || 1);
}

function getMmButtonLabel(symbol) {
  let label = '';
  if (window.profileSizingMode === 'fixed_amount') {
    label = 'BID';
  } else {
    const lotSize = getMmOrderLotSize(symbol);
    label = `${lotSize} Lot`;
  }
  const symU = (symbol || '').toUpperCase();
  if (window.mmAutoTradeEnabled && window.mmAutoWaitingMap && window.mmAutoWaitingMap[symU] !== undefined) {
    return `${label} ⏳${window.mmAutoWaitingMap[symU]}s`;
  }
  return label;
}

/**
 * Formats a USD value in compact notation matching Delta Exchange (e.g. $10.21M, $9.31M, $450.5K, $0)
 */
function formatCompactUsd(val) {
  if (val === null || val === undefined || isNaN(val)) return '--';
  const num = Number(val);
  if (num <= 0) return '$0';
  if (num >= 1e9) return `$${(num / 1e9).toFixed(2)}B`;
  if (num >= 1e6) return `$${(num / 1e6).toFixed(2)}M`;
  if (num >= 1e3) return `$${(num / 1e3).toFixed(1)}K`;
  return `$${num.toFixed(2)}`;
}

/**
 * Safe, self-contained coin amount formatter (independent of external script load order)
 */
function formatCoinAmount(val, decimals = 3) {
  if (val === null || val === undefined || isNaN(val)) return '--';
  return Number(val).toLocaleString('en-US', {
    minimumFractionDigits: 0,
    maximumFractionDigits: decimals
  });
}

/**
 * Formats quote age cleanly: e.g. 0.2s, 2.3s, 14.5s (strictly NO 'ago' text)
 */
function formatMmAge(ts) {
  if (!ts) return '--';
  const now = Date.now();
  let timeMs = Number(ts);
  if (isNaN(timeMs) || timeMs <= 0) return '--';
  // Support microsecond timestamps (16-digits from Delta Exchange)
  if (timeMs > 1e14) timeMs = Math.round(timeMs / 1000);
  // Support second timestamps (10-digits)
  else if (timeMs < 1e11) timeMs = timeMs * 1000;

  const diffMs = Math.max(0, now - timeMs);
  const diffSec = diffMs / 1000;

  if (diffSec < 60) {
    return `${diffSec.toFixed(1)}s`;
  } else if (diffSec < 3600) {
    const mins = Math.floor(diffSec / 60);
    const remSec = (diffSec % 60).toFixed(0);
    return `${mins}m ${remSec}s`;
  } else {
    const hrs = Math.floor(diffSec / 3600);
    const remMin = Math.round((diffSec % 3600) / 60);
    return `${hrs}h ${remMin}m`;
  }
}

function getMmAgeColor(diffSec) {
  if (diffSec < 4) return '#10b981'; // fresh green
  if (diffSec < 15) return '#facc15'; // active yellow
  return '#94a3b8'; // muted gray
}

let mmAgeTimer = null;
function startMmAgingTimer() {
  if (mmAgeTimer) return;
  mmAgeTimer = setInterval(() => {
    if (activeNavTab !== 'mm' || !mmLastData || !Array.isArray(mmLastData.all_strikes)) return;
    const now = Date.now();
    mmLastData.all_strikes.forEach(item => {
      if (!item || !item.symbol || !item.last_tick_time) return;
      const elAge = document.getElementById(`mmAge_${item.symbol}`);
      if (!elAge) return;
      const diffSec = Math.max(0, (now - item.last_tick_time) / 1000);
      const ageText = formatMmAge(item.last_tick_time);
      elAge.textContent = ageText;
      elAge.style.color = getMmAgeColor(diffSec);
      const latVal = item.last_latency_ms || window.wsLastDataLatencyMs;
      const latStr = latVal ? ` • WS Data Latency: ${latVal}ms` : '';
      elAge.title = `Quote Age: ${ageText}${latStr} • Stream: l1_orderbook`;
    });
  }, 500);
}

/**
 * Updates a single strike row in-place with latest metrics and button states.
 */
function getMmItemSpotPrice(item) {
  const isEth = (item?.underlying === 'ETH') || (item?.symbol && item.symbol.includes('ETH'));
  if (isEth) {
    return (mmLastData && mmLastData.eth_spot) ? Number(mmLastData.eth_spot) : (item?.spot_price ? Number(item.spot_price) : 2300);
  }
  return (mmLastData && (mmLastData.btc_spot || mmLastData.spot_price)) ? Number(mmLastData.btc_spot || mmLastData.spot_price) : (item?.spot_price ? Number(item.spot_price) : 75000);
}

function updateMmRowInPlace(item, sym, elRow) {
  if (!item) return;
  sym = (sym || item.symbol || '').toUpperCase();
  elRow = elRow || document.getElementById(`mmRow_${sym}`);
  if (!elRow) return;

  elRow.style.display = '';

  const elBid = document.getElementById(`mmBid_${sym}`);
  if (elBid) elBid.textContent = item.bid > 0 ? item.bid.toFixed(2) : '--';

  const elAsk = document.getElementById(`mmAsk_${sym}`);
  if (elAsk) elAsk.textContent = item.ask > 0 ? item.ask.toFixed(2) : '--';

  const elSpread = document.getElementById(`mmSpread_${sym}`);
  if (elSpread) elSpread.textContent = item.spread > 0 ? item.spread.toFixed(2) : '--';

  const elTicks = document.getElementById(`mmTicks_${sym}`);
  if (elTicks) elTicks.textContent = (item.spread_ticks !== null && item.spread_ticks !== undefined) ? item.spread_ticks.toFixed(1) : '0.0';

  const elMid = document.getElementById(`mmMid_${sym}`);
  if (elMid) elMid.textContent = item.mid_price > 0 ? item.mid_price.toFixed(2) : '--';

  const elEdge = document.getElementById(`mmEdge_${sym}`);
  if (elEdge) elEdge.textContent = (item.net_edge !== null && item.net_edge !== undefined) ? item.net_edge.toFixed(2) : '--';

  const elOiVal = document.getElementById(`mmOiVal_${sym}`);
  if (elOiVal) {
    const oiCoin = Number(item.open_interest !== undefined ? item.open_interest : (item.oi_value || 0)) || 0;
    elOiVal.textContent = oiCoin > 0 ? (oiCoin >= 10 ? formatNumber(oiCoin, 0) : formatNumber(oiCoin, 2)) : '0';
  }

  const elOi = document.getElementById(`mmOi_${sym}`);
  if (elOi) {
    const spotPrice = getMmItemSpotPrice(item);
    const oiUsd = (item.open_interest_usd !== undefined && item.open_interest_usd !== null && Number(item.open_interest_usd) > 0)
      ? Number(item.open_interest_usd)
      : (item.open_interest && spotPrice ? Number(item.open_interest) * spotPrice : null);
    const oiDisplay = formatCompactUsd(oiUsd);
    elOi.textContent = oiDisplay;
    const coinStr = item.open_interest ? `${formatCoinAmount(item.open_interest, 3)} ${item.underlying || 'BTC'}` : '';
    elOi.title = `Open Interest: ${oiDisplay}${coinStr ? ` (${coinStr})` : ''}`;
  }

  const elEdgePct = document.getElementById(`mmEdgePct_${sym}`);
  if (elEdgePct) {
    const pct = item.net_edge_pct !== null && item.net_edge_pct !== undefined ? item.net_edge_pct : 0;
    elEdgePct.textContent = `${pct.toFixed(1)}%`;
    elEdgePct.className = `col-edgepct text-right ${pct >= 50 ? 'edge-highlight-high' : (pct >= 25 ? 'edge-highlight-med' : '')}`;
  }

  const elAge = document.getElementById(`mmAge_${sym}`);
  if (elAge) {
    const diffSec = Math.max(0, (Date.now() - (item.last_tick_time || Date.now())) / 1000);
    const ageText = formatMmAge(item.last_tick_time || Date.now());
    elAge.textContent = ageText;
    elAge.style.color = getMmAgeColor(diffSec);
    const latVal = item.last_latency_ms || window.wsLastDataLatencyMs;
    const latStr = latVal ? ` • WS Data Latency: ${latVal}ms` : '';
    elAge.title = `Quote Age: ${ageText}${latStr} • Stream: l1_orderbook`;
  }

  const isMaxOi = !!item.oi_reduce_only_mode;
  const activeInfo = getActiveTradeOrPositionForSymbol(sym);
  const isInTrade = !!activeInfo;

  elRow.dataset.qualified = String(item.qualified === true);
  elRow.dataset.maxOi = String(isMaxOi);

  const elAction = document.getElementById(`mmAction_${sym}`);
  if (elAction) {
    const inTradeStr = String(isInTrade);
    const existingBtn = elAction.querySelector('.mm-btn-1lot');
    const btnLabel = getMmButtonLabel(sym);
    if (elRow.dataset.inTrade !== inTradeStr || !existingBtn) {
      elRow.dataset.inTrade = inTradeStr;
      elAction.innerHTML = isMaxOi
        ? `<button type="button" class="mm-btn-1lot" disabled style="opacity:0.55; cursor:not-allowed; background:rgba(239,68,68,0.15); border-color:rgba(239,68,68,0.3); color:#fca5a5;" title="Delta Exchange has restricted this strike to Reduce-Only (Max Open Interest reached). Fresh positions cannot be opened.">
             <span>⛔ MAX OI</span>
           </button>`
        : isInTrade
          ? `<button type="button" class="mm-btn-1lot mm-btn-in-trade" data-action="in-trade" data-symbol="${sym}" onclick="handleActiveTradeBtnClick('${sym}')" title="${activeInfo.desc} • Duplicate trade blocked">
             <span>IN TRADE</span>
           </button>`
          : `<button type="button" class="mm-btn-1lot" data-action="open-modal" data-symbol="${sym}" onclick="open1LotMmModalBySymbol('${sym}')" title="${btnLabel} (No Stop-Loss, No Timeout • Cost-to-Cost or Wait)">
             <span>${btnLabel}</span>
           </button>`;
    } else if (!isInTrade && !isMaxOi && (window.profileSizingMode === 'fixed_amount' || window.mmAutoTradeEnabled)) {
      const spanEl = existingBtn.querySelector('span');
      if (spanEl && spanEl.textContent !== btnLabel) {
        spanEl.textContent = btnLabel;
      }
    }
  }

  elRow.classList.toggle('row-qualified', !!item.qualified);
  elRow.classList.toggle('row-in-trade', isInTrade);
  elRow.classList.toggle('row-max-oi', isMaxOi);
}

/**
 * Scans all rows currently rendered in the Market Making strikes table
 * and updates their Status badge, metrics, and Action button according to live trade/position state.
 */
function updateStrikesTableActiveTradeStatus() {
  const tbody = document.getElementById('mmTbody');
  if (!tbody || !mmLastData || !mmLastData.all_strikes) return;

  mmLastData.all_strikes.forEach(item => {
    if (!item || !item.symbol) return;
    const sym = item.symbol.toUpperCase();
    const row = document.getElementById(`mmRow_${sym}`);
    if (!row) return;
    updateMmRowInPlace(item, sym, row);
  });
}

/**
 * Constructs HTML string for a single strike row
 */
function buildMmRowHtml(item) {
  const isQual = item.qualified;
  const isCall = item.option_type === 'CALL';
  const typeClass = isCall ? 'mm-type-ce' : 'mm-type-pe';
  const badgeText = isCall ? 'CALL' : 'PUT';

  const isMaxOi = !!item.oi_reduce_only_mode;
  const activeInfo = getActiveTradeOrPositionForSymbol(item.symbol);
  const isInTrade = !!activeInfo;

  const rowClasses = [
    isQual ? 'row-qualified' : '',
    isInTrade ? 'row-in-trade' : '',
    isMaxOi ? 'row-max-oi' : ''
  ].filter(Boolean).join(' ');

  const bid = item.bid !== null && item.bid > 0 ? item.bid.toFixed(2) : '--';
  const ask = item.ask !== null && item.ask > 0 ? item.ask.toFixed(2) : '--';
  const spread = item.spread !== null && item.spread > 0 ? item.spread.toFixed(2) : '--';
  const isEth = (item.underlying === 'ETH') || (item.symbol && item.symbol.includes('ETH'));
  const tickVal = item.tick_size ? item.tick_size : (isEth ? 0.01 : 0.1);
  const tick = isEth ? tickVal.toFixed(2) : tickVal.toFixed(1);
  const ticks = item.spread_ticks !== null ? item.spread_ticks.toFixed(1) : '0.0';
  const mid = item.mid_price !== null && item.mid_price > 0 ? item.mid_price.toFixed(2) : '--';
  const netEdge = item.net_edge !== null ? item.net_edge.toFixed(2) : '--';
  const spotPrice = getMmItemSpotPrice(item);
  const oiUsd = (item.open_interest_usd !== undefined && item.open_interest_usd !== null && Number(item.open_interest_usd) > 0)
    ? Number(item.open_interest_usd)
    : (item.open_interest && spotPrice ? Number(item.open_interest) * spotPrice : null);
  const oiDisplay = formatCompactUsd(oiUsd);
  const coinStr = item.open_interest ? `${formatCoinAmount(item.open_interest, 3)} ${item.underlying || 'BTC'}` : '';
  const oiNum = Number(item.open_interest !== undefined ? item.open_interest : (item.oi_value || 0)) || 0;
  const oiValDisplay = oiNum > 0 ? (oiNum >= 10 ? formatNumber(oiNum, 0) : formatNumber(oiNum, 2)) : '0';
  const edgePct = item.net_edge_pct !== null ? `${item.net_edge_pct.toFixed(1)}%` : '0.0%';

  let edgeClass = '';
  if (item.net_edge_pct >= 50) edgeClass = 'edge-highlight-high';
  else if (item.net_edge_pct >= 25) edgeClass = 'edge-highlight-med';

  const asset = item.underlying || (item.symbol && item.symbol.includes('BTC') ? 'BTC' : 'ETH');
  const assetTag = `<span class="mm-asset-tag ${asset === 'ETH' ? 'tag-eth' : 'tag-btc'}" style="font-size:0.65rem; font-weight:700; padding:1px 5px; border-radius:3px; margin-right:5px; letter-spacing:0.3px; ${asset === 'ETH' ? 'background:rgba(99,102,241,0.18); color:#a5b4fc; border:1px solid rgba(99,102,241,0.35);' : 'background:rgba(245,158,11,0.18); color:#fcd34d; border:1px solid rgba(245,158,11,0.35);'}">${asset}</span>`;

  const btnLabel = getMmButtonLabel(item.symbol);
  const inTradeStr = String(isInTrade);
  const isQualStr = String(isQual);

  const actionButton = isMaxOi
    ? `<button type="button" class="mm-btn-1lot" disabled style="opacity:0.55; cursor:not-allowed; background:rgba(239,68,68,0.15); border-color:rgba(239,68,68,0.3); color:#fca5a5;" title="Delta Exchange has restricted this strike to Reduce-Only (Max Open Interest reached). Fresh positions cannot be opened.">
         <span>⛔ MAX OI</span>
       </button>`
    : isInTrade
      ? `<button type="button" class="mm-btn-1lot mm-btn-in-trade" data-action="in-trade" data-symbol="${item.symbol}" onclick="handleActiveTradeBtnClick('${item.symbol}')" title="${activeInfo.desc} • Duplicate trade blocked">
         <span>IN TRADE</span>
       </button>`
      : `<button type="button" class="mm-btn-1lot" data-action="open-modal" data-symbol="${item.symbol}" onclick="open1LotMmModalBySymbol('${item.symbol}')" title="${btnLabel} (No Stop-Loss, No Timeout • Cost-to-Cost or Wait)">
         <span>${btnLabel}</span>
       </button>`;

  return `
    <tr id="mmRow_${item.symbol}" class="${rowClasses}" data-symbol="${item.symbol}" data-in-trade="${inTradeStr}" data-qualified="${isQualStr}">
      <td class="col-symbol text-left font-mono" style="font-weight: 600; font-size: 0.76rem; letter-spacing: -0.2px;">${assetTag}${item.symbol}</td>
      <td class="col-type text-center"><span class="mm-type-badge ${typeClass}">${badgeText}</span></td>
      <td class="col-bid text-right text-green" id="mmBid_${item.symbol}">${bid}</td>
      <td class="col-ask text-right text-red" id="mmAsk_${item.symbol}">${ask}</td>
      <td class="col-spread text-right" id="mmSpread_${item.symbol}" style="font-weight: 600;">${spread}</td>
      <td class="col-ticks text-right ticks-highlight" id="mmTicks_${item.symbol}">${ticks}</td>
      <td class="col-mid text-right" id="mmMid_${item.symbol}">${mid}</td>
      <td class="col-edge text-right" id="mmEdge_${item.symbol}" style="font-weight: 600;">${netEdge}</td>
      <td class="col-oival text-right" id="mmOiVal_${item.symbol}" title="OI (same as Option Chain)" style="font-size: 0.82rem; color: var(--text-secondary);">${oiValDisplay}</td>
      <td class="col-oi text-right" id="mmOi_${item.symbol}" title="Open Interest: ${oiDisplay}${coinStr ? ` (${coinStr})` : ''}" style="font-size: 0.82rem; color: var(--text-secondary);">${oiDisplay}</td>
      <td class="col-edgepct text-right ${edgeClass}" id="mmEdgePct_${item.symbol}" style="font-size: 0.88rem;">${edgePct}</td>
      <td class="col-age text-center mono-num" id="mmAge_${item.symbol}" title="Quote Age: ${formatMmAge(item.last_tick_time || Date.now())} • Stream: l1_orderbook" style="font-size: 0.78rem; font-weight: 600; color: #10b981;">${formatMmAge(item.last_tick_time || Date.now())}</td>
      <td class="col-action text-center" id="mmAction_${item.symbol}" style="white-space: nowrap;">
        ${actionButton}
      </td>
    </tr>
  `;
}

/**
 * REAL-TIME WEBSOCKET TICK DISPATCHER (Tick-by-Tick)
 * Handles incoming WebSocket ticks from Delta Exchange and recalculates MM criteria instantaneously.
 * Uses L1 Top of Book (ob_l1) for lowest possible latency (<10ms) and zero CPU sorting overhead.
 */
function handleMmStrikesTickUpdate(data) {
  if (!data || !mmLastData || !mmLastData.all_strikes) return;

  const sym = (data.symbol || data.sy || '').toUpperCase();
  if (!sym) return;

  // O(1) Map lookup instead of O(N) linear scan across 1,300+ contracts
  const item = mmStrikesSymbolMap.get(sym);
  if (!item) return;

  item.last_tick_time = Date.now();
  if (typeof window.wsLastDataLatencyMs === 'number') {
    item.last_latency_ms = window.wsLastDataLatencyMs;
  }

  const msgType = data.type || data.channel || data.name || '';
  let rawBid = undefined;
  let rawAsk = undefined;
  let rawBidSize = undefined;
  let rawAskSize = undefined;

  // 1. Level 1 Top of Book (l1_orderbook) ultra-low-latency real-time stream
  if (msgType === 'l1_orderbook' || msgType === 'ob_l1' || data.best_bid !== undefined) {
    if (data.best_bid !== undefined && data.best_bid !== null && data.best_bid !== '' && data.best_bid !== '-') rawBid = data.best_bid;
    else if (data.bp !== undefined && data.bp !== null && data.bp !== '' && data.bp !== '-') rawBid = data.bp;

    if (data.best_ask !== undefined && data.best_ask !== null && data.best_ask !== '' && data.best_ask !== '-') rawAsk = data.best_ask;
    else if (data.ap !== undefined && data.ap !== null && data.ap !== '' && data.ap !== '-') rawAsk = data.ap;

    if (data.bid_qty !== undefined && data.bid_qty !== null) rawBidSize = data.bid_qty;
    else if (data.bs !== undefined && data.bs !== null) rawBidSize = data.bs;

    if (data.ask_qty !== undefined && data.ask_qty !== null) rawAskSize = data.ask_qty;
    else if (data.as !== undefined && data.as !== null) rawAskSize = data.as;
  } else {
    // 2. Matching engine top quotes from v2/ticker
    const quotes = data.quotes || {};
    if (quotes.best_bid !== undefined && quotes.best_bid !== null) rawBid = quotes.best_bid;
    if (quotes.best_ask !== undefined && quotes.best_ask !== null) rawAsk = quotes.best_ask;
    if (quotes.best_bid_size !== undefined) rawBidSize = quotes.best_bid_size;
    if (quotes.best_ask_size !== undefined) rawAskSize = quotes.best_ask_size;

    // 3. Fallback to direct ticker fields or legacy format
    if (rawBid === undefined && data.bid !== undefined && data.bid !== null) rawBid = data.bid;
    if (rawAsk === undefined && data.ask !== undefined && data.ask !== null) rawAsk = data.ask;
    if (rawBid === undefined && Array.isArray(data.bids) && data.bids.length > 0) {
      rawBid = data.bids[0][0];
      rawBidSize = data.bids[0][1];
    }
    if (rawAsk === undefined && Array.isArray(data.asks) && data.asks.length > 0) {
      rawAsk = data.asks[0][0];
      rawAskSize = data.asks[0][1];
    }
  }

  if (rawBidSize !== undefined && rawBidSize !== null) {
    const newBidSz = parseFloat(rawBidSize);
    if (!isNaN(newBidSz)) item.bid_size = newBidSz;
  }
  if (rawAskSize !== undefined && rawAskSize !== null) {
    const newAskSz = parseFloat(rawAskSize);
    if (!isNaN(newAskSz)) item.ask_size = newAskSz;
  }

  const rawLtp = data.close !== undefined ? data.close : data.ltp;
  const rawMark = data.mark_price;

  let changed = false;
  let isBidHigher = false;

  if (rawBid !== undefined && rawBid !== null) {
    const newBid = parseFloat(rawBid);
    if (!isNaN(newBid) && newBid !== item.bid) {
      isBidHigher = newBid > (item.bid || 0);
      item.bid = newBid;
      changed = true;
    }
  }

  if (rawAsk !== undefined && rawAsk !== null) {
    const newAsk = parseFloat(rawAsk);
    if (!isNaN(newAsk) && newAsk !== item.ask) {
      item.ask = newAsk;
      changed = true;
    }
  }

  if (rawLtp !== undefined && rawLtp !== null) {
    const newLtp = parseFloat(rawLtp);
    if (!isNaN(newLtp) && newLtp !== item.ltp) {
      item.ltp = newLtp;
    }
  }

  if (rawMark !== undefined && rawMark !== null) {
    const newMark = parseFloat(rawMark);
    if (!isNaN(newMark) && newMark !== item.mark_price) {
      item.mark_price = newMark;
    }
  }

  const rawOi = data.oi !== undefined ? data.oi : (data.oi_contracts !== undefined ? data.oi_contracts : (data.open_interest !== undefined ? data.open_interest : data.oi_value));
  if (rawOi !== undefined && rawOi !== null) {
    const newOi = parseFloat(rawOi);
    if (!isNaN(newOi) && newOi !== item.open_interest) {
      item.open_interest = newOi;
      changed = true;
    }
  }

  const rawOiUsd = data.oi_value_usd;
  if (rawOiUsd !== undefined && rawOiUsd !== null) {
    const newOiUsd = parseFloat(rawOiUsd);
    if (!isNaN(newOiUsd) && newOiUsd !== item.open_interest_usd) {
      item.open_interest_usd = newOiUsd;
      changed = true;
    }
  } else if (!item.open_interest_usd && item.open_interest) {
    const assetSpot = getMmItemSpotPrice(item);
    if (assetSpot > 0) {
      item.open_interest_usd = item.open_interest * assetSpot;
      changed = true;
    }
  }

  if (!changed) return;

  // Recalculate MM criteria in real-time
  const prevQualified = item.qualified === true;
  const criteria = getActiveMmCriteria();
  evaluateMmItemCriteria(item, criteria);

  const isNowQualified = item.qualified === true;
  const qualStatusChanged = (prevQualified !== isNowQualified);

  // Update mmQualifiedSymbolsOrder:
  // - If newly qualified: ALWAYS append to the end (bottom)!
  // - If disqualified: remove from order
  if (isNowQualified) {
    if (!mmQualifiedSymbolsOrder.includes(sym)) {
      mmQualifiedSymbolsOrder.push(sym);
    }
  } else {
    const oIdx = mmQualifiedSymbolsOrder.indexOf(sym);
    if (oIdx !== -1) {
      mmQualifiedSymbolsOrder.splice(oIdx, 1);
    }
  }

  // Update mmLastData.qualified_strikes preserving arrival order (newest at bottom)
  mmLastData.qualified_strikes = getStableQualifiedStrikes();

  // Update Summary Metrics
  const qualCount = mmLastData.qualified_strikes.length;
  const maxTicks = Math.max(0, ...mmLastData.qualified_strikes.map(x => x.spread_ticks || 0));
  const maxEdge = Math.max(0, ...mmLastData.qualified_strikes.map(x => x.net_edge_pct || 0));

  const elQual = document.getElementById('mmStatQualified');
  if (elQual) {
    elQual.textContent = qualCount;
    elQual.className = `mm-stat-val ${qualCount > 0 ? 'text-green' : 'text-muted'}`;
  }

  const elMaxTicks = document.getElementById('mmStatMaxTicks');
  if (elMaxTicks) elMaxTicks.textContent = maxTicks.toFixed(1);

  const elMaxEdge = document.getElementById('mmStatMaxEdge');
  if (elMaxEdge) elMaxEdge.textContent = `${maxEdge.toFixed(1)}%`;

  const elNavBadge = document.getElementById('navMmBadge');
  if (elNavBadge) elNavBadge.textContent = `${qualCount} Opps`;
  const elDrawerBadge = document.getElementById('drawerMmBadge');
  if (elDrawerBadge) elDrawerBadge.textContent = `${qualCount} Opps`;

  mmOnlyQualified = true;

  const elRow = document.getElementById(`mmRow_${sym}`);
  const tbody = document.getElementById('mmTbody');

  // If search filter is active, check if this contract matches the search term
  if (mmSearchTerm && mmSearchTerm.trim()) {
    const term = mmSearchTerm.trim().toLowerCase();
    const matchesSearch = sym.toLowerCase().includes(term) || String(item.strike || '').includes(term);
    if (!matchesSearch) {
      if (elRow) elRow.remove();
      return;
    }
  }

  // If in 'Show Only Qualified' mode (and no search query overriding it), handle dynamic row entry/exit seamlessly
  if (mmOnlyQualified && (!mmSearchTerm || !mmSearchTerm.trim())) {
    if (isNowQualified && !elRow) {
      // Newly qualified strike! If table currently has empty placeholder, re-render
      if (tbody && tbody.querySelector('td[colspan]')) {
        renderMmTableRows();
        return;
      } else if (tbody) {
        tbody.insertAdjacentHTML('beforeend', buildMmRowHtml(item));
        return;
      }
    } else if (!isNowQualified && elRow) {
      // Strike fell out of qualification
      elRow.remove();
      if (tbody && tbody.children.length === 0) {
        renderMmTableRows();
      }
      return;
    }
  }

  if (!elRow) {
    // If not in DOM, check if it should now be added
    if (isNowQualified || (mmSearchTerm && mmSearchTerm.trim())) {
      if (tbody && tbody.querySelector('td[colspan]')) {
        renderMmTableRows();
      } else if (tbody) {
        tbody.insertAdjacentHTML('beforeend', buildMmRowHtml(item));
      }
    }
    return;
  }

  // Update existing row in-place for 0-latency microsecond rendering with ZERO table rebuilds
  updateMmRowInPlace(item, sym, elRow);
}

/**
 * Handles switching underlying asset
 */
function onMmUnderlyingChange(asset) {
  const cleanAsset = (asset || 'ALL').toUpperCase();
  mmCurrentUnderlying = ['ALL', 'BTC', 'ETH'].includes(cleanAsset) ? cleanAsset : 'ALL';
  try {
    localStorage.setItem('mm_filter_underlying', mmCurrentUnderlying);
  } catch (e) { }
  mmSelectedExpiry = 'ALL';
  loadMarketMakingStrikes(mmCurrentUnderlying, 'ALL');
}

/**
 * Handles changes to threshold filter inputs
 */
let mmFilterDebounce = null;
function onMmCriteriaChange() {
  clearTimeout(mmFilterDebounce);
  mmFilterDebounce = setTimeout(() => {
    try {
      const b = document.getElementById('mmInpMinBid')?.value ?? '';
      const t = document.getElementById('mmInpMinTicks')?.value ?? '';
      const e = document.getElementById('mmInpMinEdge')?.value ?? '';
      const oBtc = document.getElementById('mmInpMinOiBtc')?.value ?? '';
      const oEth = document.getElementById('mmInpMinOiEth')?.value ?? '';
      localStorage.setItem('mm_filter_min_bid', b);
      localStorage.setItem('mm_filter_min_ticks', t);
      localStorage.setItem('mm_filter_min_edge', e);
      localStorage.setItem('mm_filter_min_oi_btc', oBtc);
      localStorage.setItem('mm_filter_min_oi_eth', oEth);

      // Sync filter criteria to backend .env so 24/7 Telegram scanner uses the exact same filters
      if (typeof ApiService !== 'undefined' && typeof ApiService.saveMarketMakingConfig === 'function') {
        ApiService.saveMarketMakingConfig({
          min_bid_price: b.trim() === '' ? 0 : (parseFloat(b) || 0),
          min_spread_ticks: t.trim() === '' ? 0 : (parseFloat(t) || 0),
          min_net_edge_pct: e.trim() === '' ? -999999 : (parseFloat(e) || 0),
          min_oi_btc: oBtc.trim() === '' ? 0 : (parseFloat(oBtc) || 0),
          min_oi_eth: oEth.trim() === '' ? 0 : (parseFloat(oEth) || 0)
        }).catch(() => {});
      }
      if (window.mmAutoTradeEnabled && typeof syncAutoTradeFiltersIfEnabled === 'function') {
        syncAutoTradeFiltersIfEnabled();
      }
    } catch (err) { }

    if (!mmLastData || !mmLastData.all_strikes) {
      loadMarketMakingStrikes(mmCurrentUnderlying, mmSelectedExpiry);
      return;
    }

    // Instantly re-evaluate all strikes in memory with new criteria
    const criteria = getActiveMmCriteria();
    mmLastData.all_strikes.forEach(item => {
      evaluateMmItemCriteria(item, criteria);
    });

    mmLastData.qualified_strikes = getStableQualifiedStrikes();

    mmLastData.summary = {
      total_scanned: mmLastData.all_strikes.length,
      total_qualified: mmLastData.qualified_strikes.length,
      max_spread_ticks: Math.max(0, ...mmLastData.qualified_strikes.map(x => x.spread_ticks || 0)),
      max_net_edge_pct: Math.max(0, ...mmLastData.qualified_strikes.map(x => x.net_edge_pct || 0))
    };

    renderMarketMakingView(mmLastData);
  }, 250);
}

/**
 * Toggles whether only qualified rows are displayed
 */
function toggleMmOnlyQualified(checked) {
  mmOnlyQualified = checked;
  renderMmTableRows();
}

/**
 * Searches strikes by symbol or strike price
 */
function onMmSearch(val) {
  mmSearchTerm = val;
  renderMmTableRows();
}

/**
 * 1-Click: Transfers selected market making option directly into Multi-Leg Studio
 */
function addMmStrikeToStudio(symbol, side, optionType, strike, expiry, price) {
  if (typeof addNewLegRow !== 'function' && typeof legRows === 'undefined') {
    if (typeof showToast === 'function') {
      showToast('Multi-Leg Trading Studio is not initialized', 'error');
    }
    return;
  }

  // Switch to studio tab
  if (typeof switchNavTab === 'function') {
    switchNavTab('studio');
  }

  const underlyingSelect = document.getElementById('selUnderlying');
  if (underlyingSelect) {
    underlyingSelect.value = mmCurrentUnderlying;
  }

  const defaultSizeInp = document.getElementById('inpDefaultSize');
  const sz = defaultSizeInp ? (parseInt(defaultSizeInp.value) || 1) : 1;

  if (typeof legRows !== 'undefined' && Array.isArray(legRows)) {
    legRows.push({
      side: side.toLowerCase(),
      option_type: optionType.toLowerCase(),
      strike: strike,
      symbol: symbol,
      order_type: 'limit',
      size: sz,
      limit_price: price > 0 ? price : '',
      use_full_margin: false
    });

    if (typeof renderLegRows === 'function') {
      renderLegRows();
    }
    if (typeof updateStrategyMarginRequirement === 'function') {
      updateStrategyMarginRequirement();
    }
    if (typeof showToast === 'function') {
      showToast(`⚡ Added ${symbol} to Multi-Leg Studio (${side.toUpperCase()} ${optionType.toUpperCase()})`, 'success');
    }
  }
}

// ==============================================================================
// 1-LOT MARKET MAKING TRADE CONTROLLER & MODAL
// ==============================================================================

let mmActiveTradesCache = [];
let mmSelectedTradeItem = null;
let mmTradePollTimer = null;
let mmExpandedCycles = new Set();
const mmLaunchingSymbols = new Set();

/**
 * Directly launches an MM Trade Cycle for a selected strike (1-Click Launch, no modal popup)
 */
async function open1LotMmModalBySymbol(symbol) {
  if (!symbol) return;
  const sym = symbol.toUpperCase().trim();

  // Guard against starting duplicate trade on active strike
  const activeInfo = getActiveTradeOrPositionForSymbol(sym);
  if (activeInfo) {
    handleActiveTradeBtnClick(sym);
    return;
  }

  // Prevent accidental double-click while launch request is in flight
  if (mmLaunchingSymbols.has(sym)) return;

  let item = null;
  if (mmLastData && mmLastData.all_strikes) {
    item = mmLastData.all_strikes.find(x => x && x.symbol && x.symbol.toUpperCase() === sym);
  }

  if (!item) {
    if (typeof showToast === 'function') showToast(`Could not find details for ${sym}`, 'error');
    return;
  }

  // Guard against Max OI Breached (Delta Exchange Reduce-Only Mode)
  if (item.oi_reduce_only_mode) {
    if (typeof showToast === 'function') {
      showToast(`⛔ ${sym} cannot be traded: Delta Exchange has placed this strike into Reduce-Only mode because Max Open Interest is breached. Please choose an adjacent strike.`, 'error');
    }
    return;
  }

  const isEth = (item.underlying === 'ETH') || (item.symbol && item.symbol.includes('ETH'));
  const tick = item.tick_size ? item.tick_size : (isEth ? 0.01 : 0.1);
  const bidVal = item.bid !== null && item.bid > 0 ? item.bid : 0;
  const askVal = item.ask !== null && item.ask > 0 ? item.ask : 0;

  // Recommended entry price: Best Bid + 1 Tick (if below ask), else Best Bid
  let recBuy = bidVal > 0 ? bidVal : 1.0;
  if (askVal > 0 && (bidVal + tick) < askVal) {
    recBuy = bidVal + tick;
  }
  recBuy = Math.round(recBuy / tick) * tick;

  // Recommended target exit: Best Ask - 1 Tick
  let recSell = askVal > 0 ? (askVal - tick) : (recBuy + 1.0);
  if (recSell <= recBuy) recSell = recBuy + tick;
  recSell = Math.round(recSell / tick) * tick;

  const buyPrice = parseFloat(recBuy.toFixed(2));
  const sellPrice = parseFloat(recSell.toFixed(2));
  const tradeSize = Math.max(1, getMmOrderLotSize(item.symbol, buyPrice));
  const activeAcct = window.currentActiveAccount || 'sub';

  mmLaunchingSymbols.add(sym);
  const rowBtn = document.querySelector(`#mm-row-${sym} .mm-action-btn`);
  const prevBtnText = rowBtn ? rowBtn.textContent : null;
  if (rowBtn) {
    rowBtn.disabled = true;
    rowBtn.textContent = 'Placing...';
  }

  try {
    const payload = {
      symbol: item.symbol,
      size: tradeSize,
      entry_price: buyPrice,
      target_exit_price: sellPrice,
      sizing_mode: window.profileSizingMode || 'fixed_lot',
      fixed_amount_inr: window.profileFixedAmountInr || 100,
      usd_to_inr_rate: window.profileUsdInrRate || window.usdToInrRate || 85,
      cost_to_cost_ticks: window.profileCostToCostTicks !== undefined ? window.profileCostToCostTicks : undefined,
      min_spread_pct: 0.60,
      account: activeAcct
    };

    const res = await ApiService.startMMTrade(payload);

    if (res && res.success) {
      if (typeof showToast === 'function') {
        showToast(`${tradeSize}-Lot MM Cycle launched for ${item.symbol} on [${activeAcct.toUpperCase()}]!`, 'success');
      }
      pollActiveMmTrades();
    } else {
      if (typeof showToast === 'function') {
        showToast(`Trade failed: ${res?.error || 'Unknown error'}`, 'error');
      }
    }
  } catch (err) {
    if (typeof showToast === 'function') {
      showToast(`Error: ${err.message}`, 'error');
    }
  } finally {
    mmLaunchingSymbols.delete(sym);
    if (rowBtn && document.body.contains(rowBtn)) {
      rowBtn.disabled = false;
      if (prevBtnText !== null && rowBtn.textContent === 'Placing...') {
        rowBtn.textContent = prevBtnText;
      }
    }
  }
}

/**
 * Legacy modal opener (kept for compatibility if called directly)
 */
function open1LotMmModalDialog(symbol) {
  if (!symbol) return;
  const sym = symbol.toUpperCase().trim();

  // Guard against starting duplicate trade on active strike
  const activeInfo = getActiveTradeOrPositionForSymbol(sym);
  if (activeInfo) {
    handleActiveTradeBtnClick(sym);
    return;
  }

  let item = null;

  if (mmLastData && mmLastData.all_strikes) {
    item = mmLastData.all_strikes.find(x => x && x.symbol && x.symbol.toUpperCase() === sym);
  }

  if (!item) {
    if (typeof showToast === 'function') showToast(`Could not find details for ${sym}`, 'error');
    return;
  }

  // Guard against Max OI Breached (Delta Exchange Reduce-Only Mode)
  if (item.oi_reduce_only_mode) {
    if (typeof showToast === 'function') {
      showToast(`⛔ ${sym} cannot be traded: Delta Exchange has placed this strike into Reduce-Only mode because Max Open Interest is breached. Please choose an adjacent strike.`, 'error');
    }
    return;
  }

  mmSelectedTradeItem = item;

  const modal = document.getElementById('mmTradeModal');
  const elSymbol = document.getElementById('mmModalSymbol');
  const elAccount = document.getElementById('mmModalAccount');
  const elBid = document.getElementById('mmModalBid');
  const elAsk = document.getElementById('mmModalAsk');
  const inpBuy = document.getElementById('mmModalInpBuyPrice');
  const inpSell = document.getElementById('mmModalInpSellPrice');

  if (elSymbol) elSymbol.textContent = item.symbol;
  if (elAccount) {
    const activeAcct = (window.currentActiveAccount || 'sub').toUpperCase();
    elAccount.textContent = activeAcct;
  }

  const isEth = (item.underlying === 'ETH') || (item.symbol && item.symbol.includes('ETH'));
  const tick = item.tick_size ? item.tick_size : (isEth ? 0.01 : 0.1);
  const bidVal = item.bid !== null && item.bid > 0 ? item.bid : 0;
  const askVal = item.ask !== null && item.ask > 0 ? item.ask : 0;

  if (elBid) elBid.textContent = bidVal > 0 ? `$${bidVal.toFixed(2)}` : '--';
  if (elAsk) elAsk.textContent = askVal > 0 ? `$${askVal.toFixed(2)}` : '--';

  // Calculate default recommended entry price: Best Bid + 1 Tick (if below ask), else Best Bid
  let recBuy = bidVal > 0 ? bidVal : 1.0;
  if (askVal > 0 && (bidVal + tick) < askVal) {
    recBuy = bidVal + tick;
  }
  recBuy = Math.round(recBuy / tick) * tick;

  // Calculate default recommended target exit: Best Ask - 1 Tick
  let recSell = askVal > 0 ? (askVal - tick) : (recBuy + 1.0);
  if (recSell <= recBuy) recSell = recBuy + tick;
  recSell = Math.round(recSell / tick) * tick;

  if (inpBuy) inpBuy.value = recBuy.toFixed(2);
  if (inpSell) inpSell.value = recSell.toFixed(2);

  const elPreviewMaxCeiling = document.getElementById('mmModalPreviewMaxCeiling');
  if (elPreviewMaxCeiling) {
    if (askVal > 0 && recBuy > 0 && askVal > recBuy) {
      const spread = askVal - recBuy;
      let calcCeiling = askVal - (spread * 0.60);
      calcCeiling = Math.round(calcCeiling / tick) * tick;
      calcCeiling = Math.max(recBuy, calcCeiling);
      elPreviewMaxCeiling.textContent = `$${calcCeiling.toFixed(2)}`;
    } else {
      elPreviewMaxCeiling.textContent = 'Auto (60% Spread)';
    }
  }

  const isBtc = (item.symbol || '').includes('BTC');
  const defaultSize = getMmOrderLotSize(item.symbol, recBuy);
  const inpSize = document.getElementById('mmModalInpSize');
  const noteUnit = document.getElementById('mmModalLotUnitNote');
  if (inpSize) inpSize.value = defaultSize;
  if (noteUnit) {
    noteUnit.textContent = window.profileSizingMode === 'fixed_amount'
      ? `Fixed ₹${window.profileFixedAmountInr || 100} @ $${recBuy.toFixed(2)} (${isBtc ? '0.001 BTC' : '0.01 ETH'}/lot)`
      : (isBtc ? '1 lot = 0.001 BTC' : '1 lot = 0.01 ETH');
  }

  const btnLaunch = document.getElementById('btnLaunchMmTrade');
  if (btnLaunch) {
    btnLaunch.textContent = '⚡ Launch MM Order';
  }

  if (modal) {
    modal.style.display = 'flex';
    setTimeout(() => {
      if (btnLaunch && !btnLaunch.disabled) btnLaunch.focus();
    }, 25);
  }
}

if (!window._mmTradeModalKeyBound) {
  window._mmTradeModalKeyBound = true;
  document.addEventListener('keydown', (e) => {
    const modal = document.getElementById('mmTradeModal');
    if (!modal || modal.style.display === 'none' || modal.style.display === '') return;

    if (e.key === 'Escape') {
      e.preventDefault();
      close1LotMmModal();
      return;
    }

    const cancelBtn = modal.querySelector('button[onclick="close1LotMmModal()"]');
    const btnLaunch = document.getElementById('btnLaunchMmTrade');

    if (e.key === 'Enter') {
      if (document.activeElement === cancelBtn) {
        e.preventDefault();
        close1LotMmModal();
      } else if (btnLaunch && !btnLaunch.disabled) {
        e.preventDefault();
        confirmAndLaunch1LotTrade();
      }
      return;
    }

    if (e.key === 'Tab' || e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const focusables = [
        document.getElementById('mmModalInpSize'),
        document.getElementById('mmModalInpBuyPrice'),
        document.getElementById('mmModalInpSellPrice'),
        cancelBtn,
        btnLaunch
      ].filter(el => el && !el.disabled && el.offsetParent !== null);
      if (focusables.length === 0) return;

      e.preventDefault();
      const curIdx = focusables.indexOf(document.activeElement);
      const goPrev = (e.key === 'ArrowUp') || (e.key === 'Tab' && e.shiftKey);
      let nextIdx;
      if (curIdx === -1) {
        nextIdx = goPrev ? focusables.length - 1 : 0;
      } else {
        nextIdx = goPrev
          ? (curIdx - 1 + focusables.length) % focusables.length
          : (curIdx + 1) % focusables.length;
      }
      const targetEl = focusables[nextIdx];
      targetEl.focus();
      if (targetEl.tagName === 'INPUT' && typeof targetEl.select === 'function') {
        targetEl.select();
      }
    }
  });
}

/**
 * Updates launch button text when size input changes
 */
function onMmModalSizeChange() {
  const inpSize = document.getElementById('mmModalInpSize');
  const btnLaunch = document.getElementById('btnLaunchMmTrade');
  const size = Math.max(1, parseInt(inpSize?.value || '1'));
  if (btnLaunch) {
    btnLaunch.textContent = '⚡ Launch MM Order';
  }
}

function close1LotMmModal() {
  const modal = document.getElementById('mmTradeModal');
  if (modal) modal.style.display = 'none';
  mmSelectedTradeItem = null;
}

/**
 * Launches the MM Trade Cycle on Delta Exchange with configured lot size
 */
async function confirmAndLaunch1LotTrade() {
  if (!mmSelectedTradeItem) {
    showToast('No strike selected', 'error');
    return;
  }

  const btn = document.getElementById('btnLaunchMmTrade');
  const inpSize = document.getElementById('mmModalInpSize');
  const tradeSize = Math.max(1, parseInt(inpSize?.value || '1'));

  if (btn) {
    btn.disabled = true;
    btn.textContent = '🚀 Placing Order...';
  }

  const inpBuy = document.getElementById('mmModalInpBuyPrice');
  const inpSell = document.getElementById('mmModalInpSellPrice');

  const buyPrice = inpBuy && inpBuy.value ? parseFloat(inpBuy.value) : null;
  const sellPrice = inpSell && inpSell.value ? parseFloat(inpSell.value) : null;
  const activeAcct = window.currentActiveAccount || 'sub';

  const selectedSymbol = mmSelectedTradeItem ? mmSelectedTradeItem.symbol : '';

  // Prevent duplicate trade execution if trade cycle is already active
  const activeInfo = getActiveTradeOrPositionForSymbol(selectedSymbol);
  if (activeInfo) {
    if (typeof showToast === 'function') {
      showToast(`⚠️ Cannot start trade: ${selectedSymbol} is already active (${activeInfo.label})! Duplicate trade blocked.`, 'error');
    }
    close1LotMmModal();
    if (btn) {
      btn.disabled = false;
      btn.textContent = '⚡ Launch MM Order';
    }
    return;
  }

  try {
    const payload = {
      symbol: selectedSymbol,
      size: tradeSize,
      entry_price: buyPrice,
      target_exit_price: sellPrice,
      sizing_mode: window.profileSizingMode || 'fixed_lot',
      fixed_amount_inr: window.profileFixedAmountInr || 100,
      usd_to_inr_rate: window.profileUsdInrRate || window.usdToInrRate || 85,
      cost_to_cost_ticks: window.profileCostToCostTicks !== undefined ? window.profileCostToCostTicks : undefined,
      min_spread_pct: 0.60,
      account: activeAcct
    };

    const res = await ApiService.startMMTrade(payload);

    if (res && res.success) {
      close1LotMmModal();
      if (typeof showToast === 'function') {
        showToast(`⚡ ${tradeSize}-Lot MM Cycle launched for ${selectedSymbol} on [${activeAcct.toUpperCase()}]!`, 'success');
      }
      pollActiveMmTrades();
    } else {
      if (typeof showToast === 'function') {
        showToast(`Trade failed: ${res?.error || 'Unknown error'}`, 'error');
      }
    }
  } catch (err) {
    if (typeof showToast === 'function') {
      showToast(`Error: ${err.message}`, 'error');
    }
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = '⚡ Launch MM Order';
    }
  }
}

/**
 * Polls active MM trades from server every 2.5s with concurrency lock
 */
let isPollingMmTrades = false;

async function pollActiveMmTrades() {
  if (isPollingMmTrades) return;
  isPollingMmTrades = true;
  try {
    const res = await ApiService.getActiveMMTrades();
    if (res && res.success && Array.isArray(res.trades)) {
      mmActiveTradesCache = res.trades;
      renderActiveMmTrades(res.trades);
    }
  } catch (e) {
    // Quietly ignore background poll error
  } finally {
    isPollingMmTrades = false;
  }
}

/**
 * Formats numeric price cleanly according to tick size
 */
function formatMmPrice(val, tickSize) {
  if (val === null || val === undefined || isNaN(val)) return '';
  const num = Number(val);
  if (num <= 0) return '';
  const tickStr = (tickSize || 0.01).toString();
  const decimals = tickStr.includes('.') ? tickStr.split('.')[1].length : 2;
  return num.toFixed(Math.max(2, Math.min(4, decimals)));
}

/**
 * Handles dropdown change in DUAL_ACTIVE
 */
function onMmTradeSideChanged(tradeId) {
  const sel = document.getElementById(`selSide_${tradeId}`);
  const inp = document.getElementById(`inpUpload_${tradeId}`);
  if (!sel || !inp) return;
  inp.dataset.dirty = 'false';
  if (sel.value === 'buy') {
    inp.value = sel.dataset.buy || '';
  } else {
    inp.value = sel.dataset.sell || '';
  }
}
window.onMmTradeSideChanged = onMmTradeSideChanged;

/**
 * Renders active MM trade cards in dashboard (Preserves input focus and typed values!)
 */
function renderActiveMmTrades(trades) {
  const panel = document.getElementById('mmActiveTradesPanel');
  const listEl = document.getElementById('mmActiveTradesList');
  if (!panel || !listEl) return;

  // Filter ONLY active running trades (exclude completed, cancelled, closed)
  const activeTrades = (trades || []).filter(t =>
    t && t.is_running && !['COMPLETED_PROFIT', 'COMPLETED_COST', 'CANCELLED', 'ERROR'].includes(t.state)
  );

  if (activeTrades.length === 0) {
    panel.style.display = 'none';
    listEl.innerHTML = '';
    updateStrikesTableActiveTradeStatus();
    return;
  }

  panel.style.display = 'flex';

  // 1. Remove cards that are no longer active
  const activeIds = new Set(activeTrades.map(t => String(t.trade_id)));
  Array.from(listEl.children).forEach(child => {
    const tid = child.id ? child.id.replace('card_', '') : null;
    if (tid && !activeIds.has(tid)) {
      child.remove();
    }
  });

  // 2. Add or update each trade card
  activeTrades.forEach(t => {
    let stateBadge = '';
    let cardClass = 'mm-trade-card';

    const pausedCountdownStr = (window.mmPausedCountdownMap && window.mmPausedCountdownMap[t.trade_id] !== undefined)
      ? ` • ⏳ ${window.mmPausedCountdownMap[t.trade_id]}s`
      : '';

    if (t.state === 'DUAL_ACTIVE') {
      const tot = t.total_size || t.size || 1;
      const bFill = t.buy_filled_qty || 0;
      const sFill = t.sell_filled_qty || 0;
      const sPlaced = t.sell_placed_qty || (bFill - sFill);
      const bPrice = t.buy_limit_price ? `$${t.buy_limit_price.toFixed(2)}` : '--';
      const sPrice = t.sell_limit_price ? `$${t.sell_limit_price.toFixed(2)}` : '--';
      if (t.buy_peg_status === 'PAUSED_LOW_EDGE' || t.buy_peg_status === 'PAUSED_LOW_TICKS') {
        const reason = t.buy_peg_status === 'PAUSED_LOW_TICKS' ? 'LOW TICKS' : 'LOW EDGE';
        stateBadge = `<span class="mm-trade-badge paused" title="BUY paused by ${reason} guard while SELL exit remains active">⏸️ BUY PAUSED (${reason}${pausedCountdownStr}) | SELL ${sPlaced} Lots @ ${sPrice}</span>`;
        cardClass += ' paused-guard';
      } else {
        stateBadge = `<span class="mm-trade-badge dual" title="Dual-Sided: Resting Buy pegging bid while Sell exit floats at ask">⚡ DUAL: BUY ${bFill}/${tot} @ ${bPrice} | SELL ${sPlaced} Lots @ ${sPrice}</span>`;
        cardClass += ' dual-active';
      }
    } else if (t.state === 'BUY_PARTIAL') {
      const tot = t.total_size || t.size || 1;
      const filled = t.buy_filled_qty || 0;
      stateBadge = `<span class="mm-trade-badge buying">⚡ PARTIAL BUY: ${filled}/${tot} Lots Filled @ $${t.buy_fill_price || t.buy_limit_price || '--'}</span>`;
    } else if (t.state === 'BUY_OPEN' || t.state === 'PLACING_BUY') {
      if (t.buy_peg_status === 'PAUSED_LOW_EDGE') {
        stateBadge = `<span class="mm-trade-badge paused" title="Edge % Guard: BUY order paused until live Edge % recovers.">⏸️ PAUSED (LOW EDGE${pausedCountdownStr})</span>`;
        cardClass += ' paused-guard';
      } else if (t.buy_peg_status === 'PAUSED_LOW_TICKS') {
        stateBadge = `<span class="mm-trade-badge paused" title="Spread Ticks Guard: BUY order paused until live Spread Ticks widen.">⏸️ PAUSED (LOW TICKS${pausedCountdownStr})</span>`;
        cardClass += ' paused-guard';
      } else if (t.buy_peg_status === 'GUARD_SPREAD_COLLAPSED') {
        stateBadge = `<span class="mm-trade-badge" style="background: rgba(245, 158, 11, 0.25); color: #f59e0b; border: 1px solid #f59e0b;" title="Minimum Spread Guard: Remaining spread is too narrow. Chasing blocked to protect capital.">🛡️ SPREAD GUARD: HOLDING @ $${t.buy_limit_price || '--'}</span>`;
      } else if (t.buy_peg_status === 'GUARD_PINGPONG_FREEZE') {
        stateBadge = `<span class="mm-trade-badge" style="background: rgba(56, 189, 248, 0.22); color: #38bdf8; border: 1px solid #38bdf8;" title="Ping-Pong Freeze: Rival peg algo detected. Holding BUY price without chasing UP.">🧊 PING-PONG FREEZE @ $${t.buy_limit_price || '--'}</span>`;
      } else if (t.buy_peg_status === 'GUARD_MAX_ENTRY_REACHED') {
        stateBadge = `<span class="mm-trade-badge" style="background: rgba(56, 189, 248, 0.25); color: #38bdf8; border: 1px solid #38bdf8;" title="Max Entry Ceiling Guard: Capped at safe entry limit.">🛡️ CHASE CAP: $${t.buy_limit_price || '--'}</span>`;
      } else {
        stateBadge = `<span class="mm-trade-badge buying">🎯 BUY PEG: #1 Bid @ $${t.buy_limit_price || '--'}</span>`;
      }
    } else if (t.state === 'REJECTED_TIGHT_SPREAD') {
      stateBadge = `<span class="mm-trade-badge" style="background: rgba(239, 68, 68, 0.2); color: #ef4444;">🛡️ REJECTED: TIGHT SPREAD</span>`;
    } else if (t.state === 'BUY_FILLED') {
      stateBadge = `<span class="mm-trade-badge selling">BUY FILLED (${t.size} Lots) @ $${t.buy_fill_price || '--'}</span>`;
    } else if (t.state === 'SELL_PARTIAL') {
      const sold = t.sell_filled_qty || 0;
      stateBadge = `<span class="mm-trade-badge selling">⚡ PARTIAL EXIT: ${sold}/${t.size} Sold @ $${t.sell_fill_price || t.sell_limit_price || '--'}</span>`;
    } else if (t.state === 'SELL_OPEN' || t.state === 'PLACING_SELL') {
      stateBadge = `<span class="mm-trade-badge selling">🚀 SELL PEG: Float @ $${t.sell_limit_price || '--'}</span>`;
    } else if (t.state === 'WAITING_COST_TO_COST') {
      stateBadge = `<span class="mm-trade-badge cost-wait">🛡️ COST FLOOR: Breakeven @ $${t.cost_to_cost_price || '--'}</span>`;
      cardClass += ' waiting-cost';
    } else if (t.state === 'COMPLETED_PROFIT') {
      stateBadge = `<span class="mm-trade-badge done">PROFIT EXIT +$${t.realized_pnl.toFixed(4)}</span>`;
    } else if (t.state === 'COMPLETED_COST') {
      stateBadge = `<span class="mm-trade-badge done">COST-TO-COST BREAKEVEN</span>`;
    } else if (t.state === 'CANCELLED') {
      stateBadge = `<span class="mm-trade-badge" style="background: rgba(255,255,255,0.1); color: #94a3b8;">CANCELLED</span>`;
    } else {
      stateBadge = `<span class="mm-trade-badge" style="background: rgba(239,68,68,0.2); color: #ef4444;">${t.state}</span>`;
    }

    const curBid = (t.current_bid != null && t.current_bid > 0) ? t.current_bid : (t.competitor_bid || t.buy_limit_price);
    const curAsk = (t.current_ask != null && t.current_ask > 0) ? t.current_ask : (t.competitor_ask || t.sell_limit_price);
    const curBidStr = (curBid != null && curBid > 0) ? `$${formatMmPrice(curBid, t.tick_size)}` : '--';
    const curAskStr = (curAsk != null && curAsk > 0) ? `$${formatMmPrice(curAsk, t.tick_size)}` : '--';
    const costStr = t.buy_fill_price ? `$${t.buy_fill_price.toFixed(2)}` : 'Pending Buy';
    const activeOrderPrice = t.sell_limit_price || t.buy_limit_price || 0;
    const isManualLocked = Boolean(t.manual_buy_override || t.manual_sell_override);

    let cardEl = document.getElementById(`card_${t.trade_id}`);
    if (cardEl) {
      // ----------------------------------------------------
      // IN-PLACE UPDATE (preserves user typing and focus!)
      // ----------------------------------------------------
      // Preserve expanded state class and refresh downside details if expanded
      cardEl.className = `${cardClass} mm-trade-strip${mmExpandedCycles.has(t.trade_id) ? ' expanded' : ''}`;
      if (mmExpandedCycles.has(t.trade_id)) {
        loadMmCycleDetails(t.trade_id);
      }
      cardEl.dataset.symbol = t.symbol;

      const leftEl = cardEl.querySelector('.mm-strip-left');
      if (leftEl) {
        leftEl.innerHTML = `
          <span class="mm-trade-symbol">${t.symbol}</span>
          ${stateBadge}
          <span class="mm-strip-chip mm-chip-bidask" title="Live Market Best Bid / Ask">
            <span style="color: #94a3b8; font-weight: 600;">Bid / Ask:</span> <strong class="text-green">${curBidStr}</strong> <span style="color: #64748b;">/</span> <strong class="text-red">${curAskStr}</strong>
          </span>
          <span class="mm-strip-chip"><span style="color: #94a3b8;">Account:</span> <strong>${(t.account || 'main').toUpperCase()} (${t.size || 1} Lot${(t.size || 1) > 1 ? 's' : ''})</strong></span>
          <span class="mm-strip-chip"><span style="color: #94a3b8;">Cost:</span> <strong style="color: #38bdf8;">${costStr}</strong></span>
        `;
      }

      const selSide = cardEl.querySelector(`#selSide_${t.trade_id}`);
      if (selSide) {
        selSide.dataset.buy = t.buy_limit_price != null ? t.buy_limit_price : '';
        selSide.dataset.sell = t.sell_limit_price != null ? t.sell_limit_price : '';
        if (selSide.options && selSide.options.length >= 2) {
          selSide.options[0].text = `SELL Exit ($${t.sell_limit_price ? t.sell_limit_price.toFixed(2) : '--'})`;
          selSide.options[1].text = `BUY Peg ($${t.buy_limit_price ? t.buy_limit_price.toFixed(2) : '--'})`;
        }
      }

      const inp = cardEl.querySelector(`#inpUpload_${t.trade_id}`);
      if (inp) {
        const isFocused = (document.activeElement === inp);
        const isDirty = (inp.dataset.dirty === 'true');
        // Only update input value if user is NOT currently focused or typing in it
        if (!isFocused && !isDirty) {
          let targetPrice = activeOrderPrice;
          if (selSide && selSide.value === 'buy' && t.buy_limit_price != null) {
            targetPrice = t.buy_limit_price;
          } else if (selSide && selSide.value === 'sell' && t.sell_limit_price != null) {
            targetPrice = t.sell_limit_price;
          }
          inp.value = formatMmPrice(targetPrice, t.tick_size);
        }
        inp.step = t.tick_size || 0.1;
      }

      // Update Auto-Peg, Stop Buying and Logs buttons
      const actionsEl = cardEl.querySelector('.mm-strip-actions');
      if (actionsEl) {
        const btnAuto = actionsEl.querySelector(`#btnAuto_${t.trade_id}`);
        if (btnAuto) {
          btnAuto.style.display = isManualLocked ? 'inline-flex' : 'none';
        }
        const canStopBuy = (t.buy_unfilled_qty == null || t.buy_unfilled_qty > 0) && t.is_running;
        const buyPegOn = t.auto_buy_peg_enabled !== false;
        let lblBuyPeg = actionsEl.querySelector(`#lblBuyPeg_${t.trade_id}`);
        let btnStopBuy = actionsEl.querySelector(`#btnStopBuy_${t.trade_id}`);
        const cancelBtn = actionsEl.querySelector('.mm-btn-cancel');

        if (canStopBuy) {
          if (!lblBuyPeg) {
            lblBuyPeg = document.createElement('label');
            lblBuyPeg.id = `lblBuyPeg_${t.trade_id}`;
            lblBuyPeg.title = 'Tick to auto-adjust BUY price with market bids; untick to hold BUY price steady';
            lblBuyPeg.style.cssText = 'display:inline-flex; align-items:center; gap:4px; font-size:0.72rem; color:#cbd5e1; background:rgba(15,23,42,0.7); border:1px solid rgba(148,163,184,0.28); padding:3px 7px; border-radius:6px; cursor:pointer; user-select:none;';
            lblBuyPeg.innerHTML = `<input type="checkbox" id="chkBuyPeg_${t.trade_id}" ${buyPegOn ? 'checked' : ''} style="width:13px; height:13px; accent-color:#10b981; cursor:pointer;" onchange="toggleAutoBuyPeg('${t.trade_id}', this.checked)" /><span>Buy Peg</span>`;
            const anchor = btnStopBuy || cancelBtn;
            if (anchor) actionsEl.insertBefore(lblBuyPeg, anchor);
            else actionsEl.appendChild(lblBuyPeg);
          } else {
            const chk = lblBuyPeg.querySelector(`#chkBuyPeg_${t.trade_id}`);
            const lockUntil = (window._mmBuyPegPendingUntil && window._mmBuyPegPendingUntil[t.trade_id]) || 0;
            if (chk && !chk.disabled && Date.now() >= lockUntil) chk.checked = buyPegOn;
          }
          if (!btnStopBuy && cancelBtn) {
            btnStopBuy = document.createElement('button');
            btnStopBuy.type = 'button';
            btnStopBuy.id = `btnStopBuy_${t.trade_id}`;
            btnStopBuy.className = 'mm-btn-stop-buy';
            btnStopBuy.title = 'Cancel BUY order and stop acquiring lots; continue selling held inventory';
            btnStopBuy.innerText = 'Stop Buying';
            btnStopBuy.onclick = () => stopBuyingActiveTrade(t.trade_id);
            actionsEl.insertBefore(btnStopBuy, cancelBtn);
          }
        } else {
          if (lblBuyPeg) lblBuyPeg.remove();
          if (btnStopBuy) btnStopBuy.remove();
        }

        const staleAuto = actionsEl.querySelector(`#btnAuto_${t.trade_id}`);
        if (staleAuto) staleAuto.remove();

        let btnLogs = actionsEl.querySelector(`#btnLogs_${t.trade_id}`);
        if (!btnLogs) {
          btnLogs = document.createElement('button');
          btnLogs.type = 'button';
          btnLogs.id = `btnLogs_${t.trade_id}`;
          btnLogs.className = 'mm-btn-logs-link';
          btnLogs.title = 'View real-time execution logs for this trade';
          btnLogs.innerText = 'Logs';
          btnLogs.onclick = () => openLiveLogsForTrade(t.trade_id);
          actionsEl.appendChild(btnLogs);
        }
      }

    } else {
      // ----------------------------------------------------
      // INITIAL INSERTION (when card does not exist yet)
      // ----------------------------------------------------
      const div = document.createElement('div');
      const isExpanded = mmExpandedCycles.has(t.trade_id);
      div.className = `${cardClass} mm-trade-strip${isExpanded ? ' expanded' : ''}`;
      div.id = `card_${t.trade_id}`;
      div.dataset.symbol = t.symbol;
      div.onclick = (e) => onMmCycleCardClick(e, t.trade_id);

      const formattedVal = formatMmPrice(activeOrderPrice, t.tick_size);

      div.innerHTML = `
        <div class="mm-strip-left">
          <span class="mm-cycle-chevron" id="mmChevron_${t.trade_id}" title="Click row to view related orders & fills">▸</span>
          <span class="mm-trade-symbol">${t.symbol}</span>
          ${stateBadge}
          <span class="mm-strip-chip mm-chip-bidask" title="Live Market Best Bid / Ask">
            <span style="color: #94a3b8; font-weight: 600;">Bid / Ask:</span> <strong class="text-green">${curBidStr}</strong> <span style="color: #64748b;">/</span> <strong class="text-red">${curAskStr}</strong>
          </span>
          <span class="mm-strip-chip"><span style="color: #94a3b8;">Account:</span> <strong>${(t.account || 'main').toUpperCase()} (${t.size || 1} Lot${(t.size || 1) > 1 ? 's' : ''})</strong></span>
          <span class="mm-strip-chip"><span style="color: #94a3b8;">Cost:</span> <strong style="color: #38bdf8;">${costStr}</strong></span>
        </div>

        ${t.is_running ? `
          <div class="mm-strip-actions" onclick="event.stopPropagation()">
            ${t.state === 'DUAL_ACTIVE' ? `
              <select id="selSide_${t.trade_id}" class="mm-upload-input" style="width: auto; padding: 2px 4px;" data-buy="${t.buy_limit_price != null ? t.buy_limit_price : ''}" data-sell="${t.sell_limit_price != null ? t.sell_limit_price : ''}" onchange="onMmTradeSideChanged('${t.trade_id}')">
                <option value="sell" selected>SELL Exit ($${t.sell_limit_price ? t.sell_limit_price.toFixed(2) : '--'})</option>
                <option value="buy">BUY Peg ($${t.buy_limit_price ? t.buy_limit_price.toFixed(2) : '--'})</option>
              </select>
            ` : `<span style="font-size: 0.72rem; color: #94a3b8;">Price:</span>`}
            <input type="number" step="${t.tick_size || 0.1}" class="mm-upload-input" id="inpUpload_${t.trade_id}" value="${formattedVal}" placeholder="Price" oninput="this.dataset.dirty='true'" onkeydown="if(event.key==='Enter')uploadActiveTradePrice('${t.trade_id}')" />
            <button type="button" class="mm-btn-upload" id="btnUpload_${t.trade_id}" onclick="uploadActiveTradePrice('${t.trade_id}')">Update</button>
            <button type="button" class="mm-btn-add-lots" id="btnAddLots_${t.trade_id}" title="Add extra BUY lots to average down cost & update SELL exit" onclick="openAddLotsModal('${t.trade_id}')">+ Add Lots</button>
            <button type="button" class="mm-btn-autopeg" id="btnAuto_${t.trade_id}" style="display:${isManualLocked ? 'inline-flex' : 'none'};" title="Clear manual price lock and resume Two-Way Auto-Peg" onclick="resumeActiveTradePeg('${t.trade_id}')">Auto</button>
            ${(t.buy_unfilled_qty == null || t.buy_unfilled_qty > 0) ? `<label id="lblBuyPeg_${t.trade_id}" title="Tick to auto-adjust BUY price with market bids; untick to hold BUY price steady" style="display:inline-flex; align-items:center; gap:4px; font-size:0.72rem; color:#cbd5e1; background:rgba(15,23,42,0.7); border:1px solid rgba(148,163,184,0.28); padding:3px 7px; border-radius:6px; cursor:pointer; user-select:none;"><input type="checkbox" id="chkBuyPeg_${t.trade_id}" ${t.auto_buy_peg_enabled !== false ? 'checked' : ''} style="width:13px; height:13px; accent-color:#10b981; cursor:pointer;" onchange="toggleAutoBuyPeg('${t.trade_id}', this.checked)" /><span>Buy Peg</span></label><button type="button" class="mm-btn-stop-buy" id="btnStopBuy_${t.trade_id}" title="Cancel BUY order and stop acquiring lots; continue selling held inventory" onclick="stopBuyingActiveTrade('${t.trade_id}')">Stop Buying</button>` : ''}
            <button type="button" class="mm-btn-cancel" onclick="cancelActiveTrade('${t.trade_id}')">Stop</button>
            <button type="button" class="mm-btn-logs-link" id="btnLogs_${t.trade_id}" title="View real-time execution logs for this trade" onclick="openLiveLogsForTrade('${t.trade_id}')">Logs</button>
          </div>
        ` : ''}
        <div class="mm-cycle-details" id="mmCycleDetails_${t.trade_id}" style="display:${isExpanded ? 'block' : 'none'};" onclick="event.stopPropagation()"></div>
      `;
      listEl.appendChild(div);
      if (isExpanded) {
        loadMmCycleDetails(t.trade_id);
      }
    }
  });

  updateStrikesTableActiveTradeStatus();
}

/**
 * Uploads/updates the limit price on an active MM trade
 */
async function uploadActiveTradePrice(tradeId) {
  const inp = document.getElementById(`inpUpload_${tradeId}`);
  const btn = document.getElementById(`btnUpload_${tradeId}`);
  if (!inp || !inp.value) {
    showToast('Enter valid price to upload', 'error');
    return;
  }
  const price = parseFloat(inp.value);
  if (isNaN(price) || price <= 0) {
    showToast('Please enter a positive numeric price', 'error');
    return;
  }
  const sideEl = document.getElementById(`selSide_${tradeId}`);
  const side = sideEl ? sideEl.value : null;

  const origBtnText = btn ? btn.innerText : 'Update';
  if (btn) {
    btn.disabled = true;
    btn.innerText = '...';
  }

  try {
    const res = await ApiService.uploadMMPrice(tradeId, price, side);
    if (res && res.success) {
      inp.dataset.dirty = 'false';
      showToast(`Uploaded new limit price $${price}${side ? ` (${side.toUpperCase()})` : ''} for trade`, 'success');
      await pollActiveMmTrades();
    } else {
      showToast(`Upload failed: ${res?.error || 'Unknown error'}`, 'error');
    }
  } catch (e) {
    showToast(`Error: ${e.message}`, 'error');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerText = origBtnText;
    }
  }
}
window.uploadActiveTradePrice = uploadActiveTradePrice;

/**
 * Resumes dynamic floating peg for an active MM trade
 */
async function resumeActiveTradePeg(tradeId) {
  const sideEl = document.getElementById(`selSide_${tradeId}`);
  const side = sideEl ? sideEl.value : null;
  const btn = document.getElementById(`btnAuto_${tradeId}`);
  if (btn) {
    btn.disabled = true;
    btn.innerText = '...';
  }
  try {
    const res = await ApiService.resumeMMPeg(tradeId, side);
    if (res && res.success) {
      const inp = document.getElementById(`inpUpload_${tradeId}`);
      if (inp) inp.dataset.dirty = 'false';
      showToast('Resumed dynamic floating peg for trade', 'success');
      await pollActiveMmTrades();
    } else {
      showToast(`Failed: ${res?.error || 'Unknown error'}`, 'error');
    }
  } catch (e) {
    showToast(`Error: ${e.message}`, 'error');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerText = 'Auto';
    }
  }
}
window.resumeActiveTradePeg = resumeActiveTradePeg;

/**
 * Stops only the BUY leg of an active MM trade, allowing SELL exit orders to continue
 */
async function stopBuyingActiveTrade(tradeId) {
  if (!confirm('🛑 Stop Buying for this MM trade?\n\nThis will cancel the pending BUY order. Any filled/held open position will CONTINUE to be sold via the SELL exit order until exited.')) return;
  const btn = document.getElementById(`btnStopBuy_${tradeId}`);
  if (btn) {
    btn.disabled = true;
    btn.innerText = 'Stopping...';
  }
  try {
    const res = await ApiService.stopMMBuying(tradeId);
    if (res && res.success) {
      showToast(`Buy stopped! Managing exit for ${res.open_inventory || 0} open lot(s).`, 'success');
      await pollActiveMmTrades();
    } else {
      showToast(`Stop buying failed: ${res?.error || 'Error'}`, 'error');
    }
  } catch (e) {
    showToast(`Error: ${e.message}`, 'error');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerText = 'Stop Buying';
    }
  }
}
window.stopBuyingActiveTrade = stopBuyingActiveTrade;

async function toggleAutoBuyPeg(tradeId, enabled) {
  const chk = document.getElementById(`chkBuyPeg_${tradeId}`);
  if (!window._mmBuyPegPendingUntil) window._mmBuyPegPendingUntil = {};
  window._mmBuyPegPendingUntil[tradeId] = Date.now() + 3000;
  if (chk) chk.disabled = true;
  if (Array.isArray(mmActiveTradesCache)) {
    const cached = mmActiveTradesCache.find(x => x.trade_id === tradeId);
    if (cached) cached.auto_buy_peg_enabled = !!enabled;
  }
  try {
    const res = await ApiService.setAutoBuyPeg(tradeId, enabled);
    if (res && res.success) {
      if (chk) chk.checked = !!res.auto_buy_peg_enabled;
      if (Array.isArray(mmActiveTradesCache)) {
        const cached = mmActiveTradesCache.find(x => x.trade_id === tradeId);
        if (cached) cached.auto_buy_peg_enabled = !!res.auto_buy_peg_enabled;
      }
      if (typeof showToast === 'function') {
        showToast(enabled ? 'Buy Peg enabled for this cycle' : 'Buy Peg disabled — BUY order held steady (SELL peg runs as usual)', 'info');
      }
      if (typeof fetchActiveMmTrades === 'function') await fetchActiveMmTrades();
    } else {
      if (chk) chk.checked = !enabled;
      if (typeof showToast === 'function') showToast(`Failed: ${res?.error || 'Unknown error'}`, 'error');
    }
  } catch (e) {
    if (chk) chk.checked = !enabled;
    if (typeof showToast === 'function') showToast(`Error: ${e.message}`, 'error');
  } finally {
    if (chk) chk.disabled = false;
  }
}
window.toggleAutoBuyPeg = toggleAutoBuyPeg;

let mmAddLotsActiveTrade = null;

/**
 * Opens the + Add Lots (Average Down) modal for an active MM trade cycle
 */
function openAddLotsModal(tradeId) {
  const trade = (mmActiveTradesCache || []).find(t => t.trade_id === tradeId);
  if (!trade) {
    showToast('Active trade not found', 'error');
    return;
  }
  mmAddLotsActiveTrade = trade;

  const modal = document.getElementById('mmAddLotsModal');
  if (!modal) return;

  const held = Math.max(0, (trade.buy_filled_qty || 0) - (trade.sell_filled_qty || 0));
  const avgCost = trade.buy_fill_price ? `$${Number(trade.buy_fill_price).toFixed(2)}` : '--';
  const curBid = trade.current_bid != null ? Number(trade.current_bid) : null;
  const curAsk = trade.current_ask != null ? Number(trade.current_ask) : null;
  const tick = Number(trade.tick_size || 0.1);

  document.getElementById('mmAddLotsSubtitle').textContent = `${trade.symbol} · [${(trade.account || 'sub').toUpperCase()}]`;
  document.getElementById('mmAddLotsCurHeld').textContent = `${held} lots`;
  document.getElementById('mmAddLotsCurCost').textContent = avgCost;
  document.getElementById('mmAddLotsMarket').textContent = `${curBid != null ? '$' + curBid.toFixed(2) : '--'} / ${curAsk != null ? '$' + curAsk.toFixed(2) : '--'}`;
  document.getElementById('mmAddLotsCurSell').textContent = trade.sell_limit_price ? `$${Number(trade.sell_limit_price).toFixed(2)}` : '--';

  const inpQty = document.getElementById('mmAddLotsInpQty');
  const inpPrice = document.getElementById('mmAddLotsInpPrice');
  if (inpQty) inpQty.value = Math.max(1, Number(trade.size || 1));
  if (inpPrice) {
    inpPrice.step = tick;
    let suggested = '';
    if (curBid && curAsk && curBid + tick < curAsk) {
      suggested = (curBid + tick).toFixed(tick < 0.1 ? 2 : 1);
    } else if (curBid) {
      suggested = curBid.toFixed(tick < 0.1 ? 2 : 1);
    }
    inpPrice.value = suggested;
  }

  updateAddLotsPreview();
  modal.style.display = 'flex';
}
window.openAddLotsModal = openAddLotsModal;

function closeAddLotsModal() {
  const modal = document.getElementById('mmAddLotsModal');
  if (modal) modal.style.display = 'none';
  mmAddLotsActiveTrade = null;
}
window.closeAddLotsModal = closeAddLotsModal;

function updateAddLotsPreview() {
  const el = document.getElementById('mmAddLotsPreviewText');
  if (!el || !mmAddLotsActiveTrade) return;
  const trade = mmAddLotsActiveTrade;
  const held = Math.max(0, (trade.buy_filled_qty || 0) - (trade.sell_filled_qty || 0));
  const curCost = Number(trade.buy_fill_price || trade.buy_limit_price || 0);
  const addQty = Math.max(1, parseInt(document.getElementById('mmAddLotsInpQty')?.value || '1', 10) || 1);
  const addPrice = parseFloat(document.getElementById('mmAddLotsInpPrice')?.value || trade.current_bid || curCost || 0) || 0;

  const newTotal = held + addQty;
  const newAvg = newTotal > 0 ? ((curCost * held) + (addPrice * addQty)) / newTotal : addPrice;
  el.textContent = `${newTotal} lots total | New Avg Cost ≈ $${newAvg.toFixed(3)}`;
}
window.updateAddLotsPreview = updateAddLotsPreview;

async function submitAddLots() {
  if (!mmAddLotsActiveTrade) return;
  const tradeId = mmAddLotsActiveTrade.trade_id;
  const extraLots = parseInt(document.getElementById('mmAddLotsInpQty')?.value || '0', 10);
  const rawPrice = (document.getElementById('mmAddLotsInpPrice')?.value || '').trim();
  const limitPrice = rawPrice !== '' ? parseFloat(rawPrice) : null;

  if (!extraLots || extraLots < 1) {
    showToast('Enter extra lots >= 1', 'error');
    return;
  }
  if (limitPrice !== null && (isNaN(limitPrice) || limitPrice <= 0)) {
    showToast('Enter a valid BUY limit price > 0', 'error');
    return;
  }

  const btn = document.getElementById('btnSubmitAddLots');
  if (btn) {
    btn.disabled = true;
    btn.innerText = 'Placing...';
  }
  try {
    const res = await ApiService.addMMLots(tradeId, extraLots, limitPrice);
    if (res && res.success) {
      showToast(`➕ Added +${extraLots} lots BUY @ $${res.limit_price}`, 'success');
      closeAddLotsModal();
      await pollActiveMmTrades();
    } else {
      showToast(`Add Lots failed: ${res?.error || 'Unknown error'}`, 'error');
    }
  } catch (e) {
    showToast(`Error: ${e.message}`, 'error');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerText = '➕ Place BUY Order';
    }
  }
}
window.submitAddLots = submitAddLots;

function onMmCycleCardClick(event, tradeId) {
  if (!event || !tradeId) return;
  if (event.target.closest('.mm-strip-actions') || event.target.closest('.mm-cycle-details') || event.target.closest('button, input, select')) {
    return;
  }
  toggleMmCycleDetails(tradeId);
}
window.onMmCycleCardClick = onMmCycleCardClick;

function toggleMmCycleDetails(tradeId) {
  const card = document.getElementById(`card_${tradeId}`);
  const detailsEl = document.getElementById(`mmCycleDetails_${tradeId}`);
  if (!card || !detailsEl) return;

  if (mmExpandedCycles.has(tradeId)) {
    mmExpandedCycles.delete(tradeId);
    card.classList.remove('expanded');
    detailsEl.style.display = 'none';
  } else {
    mmExpandedCycles.add(tradeId);
    card.classList.add('expanded');
    detailsEl.style.display = 'block';
    if (!detailsEl.innerHTML.trim()) {
      detailsEl.innerHTML = `<div style="color:#94a3b8; font-size:0.76rem; padding:6px;">🔄 Loading related orders & executed trades...</div>`;
    }
    loadMmCycleDetails(tradeId);
  }
}
window.toggleMmCycleDetails = toggleMmCycleDetails;

async function loadMmCycleDetails(tradeId) {
  const detailsEl = document.getElementById(`mmCycleDetails_${tradeId}`);
  if (!detailsEl || !mmExpandedCycles.has(tradeId)) return;

  try {
    const res = await ApiService.getMMTradeDetails(tradeId);
    if (!res || !res.success) {
      detailsEl.innerHTML = `<div style="color:#fca5a5; font-size:0.76rem;">Failed to load details: ${res?.error || 'Unknown error'}</div>`;
      return;
    }

    const openOrders = res.open_orders || [];
    const fills = res.fills || [];
    const t = res.trade || {};

    let openOrdersHtml = '';
    if (openOrders.length > 0) {
      openOrdersHtml = `<div class="mm-details-orders">` + openOrders.map(o => {
        const isBuy = o.side === 'BUY';
        const costNote = (!isBuy && o.cost_floor) ? ` | Floor: $${Number(o.cost_floor).toFixed(2)}` : '';
        return `
          <div class="mm-details-order-chip ${isBuy ? 'buy' : 'sell'}">
            <span style="font-weight:800; color:${isBuy ? '#10b981' : '#f43f5e'};">OPEN ${o.side}</span>
            <span>#${o.order_id}</span>
            <span>${o.unfilled}/${o.qty} lots @ <strong>$${o.limit_price != null ? Number(o.limit_price).toFixed(2) : '--'}</strong>${costNote}</span>
            <span style="color:#94a3b8;">[${o.status}]</span>
          </div>
        `;
      }).join('') + `</div>`;
    } else {
      openOrdersHtml = `<div style="color:#94a3b8; font-size:0.74rem; margin-bottom:8px;">No open working orders right now.</div>`;
    }

    let fillsHtml = '';
    if (fills.length > 0) {
      const rowsHtml = fills.map(f => {
        const isBuy = (f.side || '').toUpperCase() === 'BUY';
        const timeStr = f.timestamp
          ? new Date(f.timestamp).toLocaleString('en-IN', {
              day: '2-digit',
              month: 'short',
              year: '2-digit',
              hour: '2-digit',
              minute: '2-digit',
              second: '2-digit'
            })
          : '--';
        return `
          <tr>
            <td>${timeStr}</td>
            <td>#${f.order_id || '--'}</td>
            <td style="font-weight:800; color:${isBuy ? '#10b981' : '#f43f5e'};">${f.side}</td>
            <td>${f.qty}</td>
            <td>$${Number(f.price || 0).toFixed(4)}</td>
            <td style="color:#94a3b8;">${f.role || 'MAKER'}</td>
          </tr>
        `;
      }).join('');

      fillsHtml = `
        <table class="mm-details-table">
          <thead>
            <tr>
              <th>Time</th>
              <th>Order ID</th>
              <th>Side</th>
              <th>Qty (Lots)</th>
              <th>Fill Price ($)</th>
              <th>Role</th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
      `;
    } else {
      fillsHtml = `<div style="color:#94a3b8; font-size:0.74rem;">No executed fills recorded yet for this cycle.</div>`;
    }

    const heldLots = Math.max(0, (t.buy_filled_qty || 0) - (t.sell_filled_qty || 0));
    const summaryLine = `
      <div style="display:flex; flex-wrap:wrap; gap:14px; margin-top:8px; padding-top:6px; border-top:1px solid rgba(255,255,255,0.06); font-size:0.72rem; color:#94a3b8; font-family:monospace;">
        <span>Bought: <strong style="color:#10b981;">${t.buy_filled_qty || 0}</strong></span>
        <span>Sold: <strong style="color:#f43f5e;">${t.sell_filled_qty || 0}</strong></span>
        <span>Held: <strong style="color:#fff;">${heldLots}</strong></span>
        <span>Avg Buy Cost: <strong style="color:#38bdf8;">${t.buy_fill_price ? '$' + Number(t.buy_fill_price).toFixed(3) : '--'}</strong></span>
        <span>Cost Floor: <strong style="color:#fbbf24;">${t.cost_to_cost_price ? '$' + Number(t.cost_to_cost_price).toFixed(2) : '--'}</strong></span>
        <span>Realized PnL: <strong style="color:${(t.realized_pnl || 0) >= 0 ? '#10b981' : '#f43f5e'};">$${Number(t.realized_pnl || 0).toFixed(5)}</strong></span>
      </div>
    `;

    detailsEl.innerHTML = openOrdersHtml + fillsHtml + summaryLine;
  } catch (e) {
    detailsEl.innerHTML = `<div style="color:#fca5a5; font-size:0.76rem;">Error loading details: ${e.message}</div>`;
  }
}
window.loadMmCycleDetails = loadMmCycleDetails;

/**
 * Cancels an active trade and squares off any open position at market order
 */
async function cancelActiveTrade(tradeId) {
  if (!confirm('🛑 Stop this MM trade and immediately close any open position with a MARKET order?')) return;
  try {
    const res = await ApiService.cancelMMTrade(tradeId, true);
    if (res && res.success) {
      if (res.closed_lots > 0) {
        showToast(`Trade stopped! Closed ${res.closed_lots} lot(s) at MARKET ($${res.market_fill_price || '--'})`, 'success');
      } else {
        showToast('Trade stopped and limit orders cancelled.', 'normal');
      }
      pollActiveMmTrades();
      // If Live Logs modal is currently open, refresh logs immediately
      const logsModal = document.getElementById('liveLogsModal');
      if (logsModal && logsModal.style.display !== 'none' && typeof refreshCurrentLogs === 'function') {
        refreshCurrentLogs();
      }
    } else {
      showToast(`Cancel failed: ${res?.error || 'Error'}`, 'error');
    }
  } catch (e) {
    showToast(`Error: ${e.message}`, 'error');
  }
}
window.cancelActiveTrade = cancelActiveTrade;

/**
 * Emergency stops all active MM trades and closes all open positions at market order
 */
async function cancelAllActiveTrades() {
  if (!confirm('🛑 EMERGENCY STOP: Stop ALL active MM trades and immediately CLOSE all open positions at MARKET order?')) return;
  try {
    const res = await ApiService.cancelAllMMTrades(true);
    if (res && res.success) {
      showToast(res.message || 'All active trades stopped and positions closed at market!', 'success');
      pollActiveMmTrades();
    } else {
      showToast(`Stop all failed: ${res?.error || 'Error'}`, 'error');
    }
  } catch (e) {
    showToast(`Error: ${e.message}`, 'error');
  }
}
window.cancelAllActiveTrades = cancelAllActiveTrades;

/**
 * Cancels all pending BUY orders across all active MM cycles while keeping held SELL exits running
 */
async function stopBuyingAllActiveTrades() {
  const candidates = (mmActiveTradesCache || []).filter(t =>
    t && t.is_running &&
    !['COMPLETED_PROFIT', 'COMPLETED_COST', 'CANCELLED', 'ERROR'].includes(t.state) &&
    (t.buy_unfilled_qty == null || t.buy_unfilled_qty > 0)
  );
  if (candidates.length === 0) {
    showToast('No active cycles with open BUY orders.', 'normal');
    return;
  }
  if (!confirm(`⏸️ Stop Buying on ALL ${candidates.length} active MM cycle(s)?\n\nThis will cancel all pending BUY orders. Any held inventory will CONTINUE to be sold via SELL exit orders.`)) return;

  try {
    const results = await Promise.allSettled(candidates.map(t => ApiService.stopMMBuying(t.trade_id)));
    const okCount = results.filter(r => r.status === 'fulfilled' && r.value && r.value.success).length;
    showToast(`⏸️ Stopped buying on ${okCount}/${candidates.length} cycle(s). SELL exits remain active.`, okCount > 0 ? 'success' : 'error');
    await pollActiveMmTrades();
  } catch (e) {
    showToast(`Error: ${e.message}`, 'error');
  }
}
window.stopBuyingAllActiveTrades = stopBuyingAllActiveTrades;

/**
 * Updates the Drawer Status Badge and Modal Status Indicator
 */
function updateTgStatusBadges(cfg) {
  const badge = document.getElementById('drawerTgStatusBadge') || document.getElementById('navTgBadge');
  const indicator = document.getElementById('tgModalStatusIndicator');
  if (!cfg) return;

  const isConfigured = Boolean(cfg.is_configured);
  const isEnabled = Boolean(cfg.enabled);

  if (badge) {
    if (!isConfigured) {
      badge.textContent = 'Setup';
      badge.style.background = 'rgba(56, 189, 248, 0.15)';
      badge.style.color = '#38bdf8';
      badge.style.borderColor = 'rgba(56, 189, 248, 0.3)';
    } else if (isEnabled) {
      badge.textContent = 'ON';
      badge.style.background = 'rgba(16, 185, 129, 0.2)';
      badge.style.color = '#10b981';
      badge.style.borderColor = 'rgba(16, 185, 129, 0.4)';
    } else {
      badge.textContent = 'OFF';
      badge.style.background = 'rgba(239, 68, 68, 0.15)';
      badge.style.color = '#ef4444';
      badge.style.borderColor = 'rgba(239, 68, 68, 0.3)';
    }
  }

  if (indicator) {
    if (!isConfigured) {
      indicator.innerHTML = '<span style="color: #fbbf24;">⚠️ Bot not configured</span>';
    } else if (isEnabled) {
      indicator.innerHTML = '<span style="color: #10b981; font-weight: 700;">● ALERTS ON</span>';
    } else {
      indicator.innerHTML = '<span style="color: #ef4444; font-weight: 700;">○ ALERTS OFF</span>';
    }
  }
}

/**
 * Syncs color of tgModalEnabled select dropdown
 */
function onTgModalEnabledChange() {
  const enSelect = document.getElementById('tgModalEnabled');
  if (!enSelect) return;
  if (enSelect.value === 'true') {
    enSelect.style.color = '#10b981';
  } else {
    enSelect.style.color = '#ef4444';
  }
}

/**
 * Handles changes to the Telegram alert duration or enabled toggle in the criteria bar
 */
async function onMmTgConfigChange() {
  const inpSec = document.getElementById('mmInpTgSec');
  const chk = document.getElementById('mmChkTgEnabled');
  const notifySecs = parseInt(inpSec ? inpSec.value : '200') || 200;
  const enabled = chk ? chk.checked : true;

  try {
    const res = await ApiService.saveTelegramConfig({
      notify_secs: notifySecs,
      enabled: enabled
    });
    if (res && res.success) {
      if (typeof showToast === 'function') {
        showToast(`Telegram alerts ${enabled ? 'Enabled (ON)' : 'Disabled (OFF)'}`, 'success');
      }
      updateTgStatusBadges(res.config);
    }
  } catch (e) {
    console.error('Failed to update Telegram settings:', e);
  }
}

/**
 * Opens User Profile & Settings full page view (or loads settings)
 */
async function openProfileModal() {
  if (typeof navigateToTab === 'function') {
    navigateToTab('settings');
  } else {
    await loadProfileSettingsForView();
  }
}

// Backwards-compatibility alias
window.openTelegramModal = openProfileModal;

/**
 * Loads User Profile & Trading Settings for the dedicated settings page
 */
async function loadProfileSettingsForView() {
  const fb = document.getElementById('tgModalFeedback');
  if (fb) fb.style.display = 'none';

  try {
    const res = await ApiService.getProfileSettings();
    if (res && res.success) {
      window.profileLotSizeBtc = res.lot_size_btc || 1;
      window.profileLotSizeEth = res.lot_size_eth || 1;
      window.profileCostToCostTicks = (res.cost_to_cost_ticks !== undefined && res.cost_to_cost_ticks !== null) ? res.cost_to_cost_ticks : 2;
      window.profileSizingMode = res.sizing_mode || 'fixed_lot';
      window.profileFixedAmountInr = res.fixed_amount_inr || 100;
      window.profileUsdInrRate = res.usd_to_inr_rate || window.usdToInrRate || 85;

      const inpBtc = document.getElementById('profileLotSizeBtc');
      const inpEth = document.getElementById('profileLotSizeEth');
      const inpC2c = document.getElementById('profileCostToCostTicks');
      const selMode = document.getElementById('profileSizingMode');
      const inpAmt = document.getElementById('profileFixedAmountInr');
      if (inpBtc) inpBtc.value = window.profileLotSizeBtc;
      if (inpEth) inpEth.value = window.profileLotSizeEth;
      if (inpC2c) inpC2c.value = window.profileCostToCostTicks;
      if (selMode) selMode.value = window.profileSizingMode;
      if (inpAmt) inpAmt.value = window.profileFixedAmountInr;
      const chkMc = document.getElementById('profileMarkCapEnabled');
      const inpMc = document.getElementById('profileMarkCapPct');
      if (chkMc) chkMc.checked = res.mark_cap_enabled !== false;
      if (inpMc && res.buy_mark_cap_pct) inpMc.value = Math.round(res.buy_mark_cap_pct * 100);
      const chkEg = document.getElementById('profileEdgeGuardEnabled');
      const inpEp = document.getElementById('profileEdgePausePct');
      const inpEr = document.getElementById('profileEdgeResumePct');
      if (chkEg) chkEg.checked = res.edge_guard_enabled !== false;
      if (inpEp && res.edge_pause_pct !== undefined) inpEp.value = res.edge_pause_pct;
      if (inpEr && res.edge_resume_pct !== undefined) inpEr.value = res.edge_resume_pct;
      const chkTg = document.getElementById('profileTickGuardEnabled');
      const inpTp = document.getElementById('profileTickPauseTicks');
      const inpTr = document.getElementById('profileTickResumeTicks');
      if (chkTg) chkTg.checked = res.tick_guard_enabled !== false;
      if (inpTp && res.tick_pause_ticks !== undefined) inpTp.value = res.tick_pause_ticks;
      if (inpTr && res.tick_resume_ticks !== undefined) inpTr.value = res.tick_resume_ticks;
      _applyAutoSettingsToInputs(res);
      onProfileSizingModeChange();
      onProfileAutoSizingModeChange();

      const cfg = res.telegram || {};
      const tokenInp = document.getElementById('tgModalBotToken');
      const chatInp = document.getElementById('tgModalChatId');
      const secInp = document.getElementById('tgModalNotifySec');
      const enSelect = document.getElementById('tgModalEnabled');

      if (tokenInp) tokenInp.value = cfg.bot_token || '';
      if (chatInp) chatInp.value = cfg.chat_id || '';
      if (secInp) secInp.value = cfg.notify_secs || 200;
      if (enSelect) {
        enSelect.value = cfg.enabled ? 'true' : 'false';
        onTgModalEnabledChange();
      }

      updateTgStatusBadges(cfg);
    }
  } catch (e) {
    console.error('Error loading Profile & Settings:', e);
  }
}

/**
 * Toggles visibility of the bot token in the settings view
 */
function toggleTgTokenVisibility() {
  const tokenInp = document.getElementById('tgModalBotToken');
  if (!tokenInp) return;
  tokenInp.type = tokenInp.type === 'password' ? 'text' : 'password';
}

/**
 * Closes User Profile & Settings modal (kept for compatibility)
 */
function closeProfileModal() {
  const modal = document.getElementById('telegramModal');
  if (modal) modal.style.display = 'none';
}

// Backwards-compatibility alias
window.closeTelegramModal = closeProfileModal;

function updateProfileFixedAmountHint() {
  const inpAmt = document.getElementById('profileFixedAmountInr');
  const hint = document.getElementById('profileFixedAmountHint');
  if (!hint) return;
  const amt = Math.max(1, parseFloat(inpAmt?.value || '100') || 100);
  const rate = Math.max(1, Number(window.profileUsdInrRate || window.usdToInrRate || 85));
  hint.textContent = `₹${amt.toFixed(0)} ≈ $${(amt / rate).toFixed(2)} USD (@ ₹${rate}/$)`;
}

function onProfileSizingModeChange() {
  const sel = document.getElementById('profileSizingMode');
  const lotBox = document.getElementById('profileFixedLotBox');
  const amtBox = document.getElementById('profileFixedAmountBox');
  const mode = sel ? sel.value : 'fixed_lot';
  if (lotBox) lotBox.style.display = mode === 'fixed_amount' ? 'none' : 'grid';
  if (amtBox) amtBox.style.display = mode === 'fixed_amount' ? 'block' : 'none';
  updateProfileFixedAmountHint();
}

function _applyAutoSettingsToInputs(src) {
  if (!src) return;
  const selAutoMode = document.getElementById('profileAutoSizingMode');
  const inpAutoAmt = document.getElementById('profileAutoFixedAmountInr');
  const inpAutoBtc = document.getElementById('profileAutoLotSizeBtc');
  const inpAutoEth = document.getElementById('profileAutoLotSizeEth');
  const inpAutoWait = document.getElementById('profileAutoWaitSec');
  const inpAutoMax = document.getElementById('profileAutoMaxConcurrent');
  const inpAutoCd = document.getElementById('profileAutoCooldownSec');
  const inpAutoPausedCancel = document.getElementById('profileAutoPausedCancelSec');
  const chkAutoStopPartial = document.getElementById('profileAutoPausedStopPartial');
  if (selAutoMode && src.auto_sizing_mode) selAutoMode.value = src.auto_sizing_mode;
  if (inpAutoAmt && src.auto_fixed_amount_inr !== undefined) inpAutoAmt.value = src.auto_fixed_amount_inr;
  if (inpAutoBtc && src.auto_lot_size_btc !== undefined) inpAutoBtc.value = src.auto_lot_size_btc;
  if (inpAutoEth && src.auto_lot_size_eth !== undefined) inpAutoEth.value = src.auto_lot_size_eth;
  if (inpAutoWait && src.auto_wait_seconds !== undefined) inpAutoWait.value = src.auto_wait_seconds;
  if (inpAutoMax && src.auto_max_concurrent !== undefined) inpAutoMax.value = src.auto_max_concurrent;
  if (inpAutoCd && src.auto_cooldown_seconds !== undefined) inpAutoCd.value = src.auto_cooldown_seconds;
  if (inpAutoPausedCancel && src.auto_paused_cancel_sec !== undefined) inpAutoPausedCancel.value = src.auto_paused_cancel_sec;
  if (chkAutoStopPartial) chkAutoStopPartial.checked = src.auto_paused_stop_partial === true;
  const chkPp = document.getElementById('profilePingPongEnabled');
  const inpPpMax = document.getElementById('profilePingPongMaxMoves');
  const inpPpWin = document.getElementById('profilePingPongWindowSec');
  const inpPpFreeze = document.getElementById('profilePingPongFreezeSec');
  const chkPpDrop = document.getElementById('profilePingPongDropSecondBid');
  if (chkPp) chkPp.checked = src.pingpong_enabled !== false;
  if (inpPpMax && src.pingpong_max_up_moves !== undefined) inpPpMax.value = src.pingpong_max_up_moves;
  if (inpPpWin && src.pingpong_window_sec !== undefined) inpPpWin.value = src.pingpong_window_sec;
  if (inpPpFreeze && src.pingpong_freeze_sec !== undefined) inpPpFreeze.value = src.pingpong_freeze_sec;
  if (chkPpDrop) chkPpDrop.checked = src.pingpong_drop_second_bid !== false;
}

function onProfileAutoSizingModeChange() {
  const sel = document.getElementById('profileAutoSizingMode');
  const lotBox = document.getElementById('profileAutoFixedLotBox');
  const amtBox = document.getElementById('profileAutoFixedAmountBox');
  const mode = sel ? sel.value : 'fixed_amount';
  if (lotBox) lotBox.style.display = mode === 'fixed_amount' ? 'none' : 'grid';
  if (amtBox) amtBox.style.display = mode === 'fixed_amount' ? 'block' : 'none';
}
window.onProfileAutoSizingModeChange = onProfileAutoSizingModeChange;

function _getCurrentMmFilterPayload() {
  const rawBid = (document.getElementById('mmInpMinBid')?.value ?? '').trim();
  const rawTicks = (document.getElementById('mmInpMinTicks')?.value ?? '').trim();
  const rawEdge = (document.getElementById('mmInpMinEdge')?.value ?? '').trim();
  const rawOiBtc = (document.getElementById('mmInpMinOiBtc')?.value ?? '').trim();
  const rawOiEth = (document.getElementById('mmInpMinOiEth')?.value ?? '').trim();
  return {
    underlying: (typeof mmCurrentUnderlying !== 'undefined' && mmCurrentUnderlying) ? mmCurrentUnderlying : 'ALL',
    min_bid: parseFloat(rawBid === '' ? '0' : rawBid) || 0,
    min_ticks: parseFloat(rawTicks === '' ? '0' : rawTicks) || 0,
    min_edge: parseFloat(rawEdge === '' ? '0' : rawEdge) || 0,
    min_oi_btc: parseFloat(rawOiBtc === '' ? '0' : rawOiBtc) || 0,
    min_oi_eth: parseFloat(rawOiEth === '' ? '0' : rawOiEth) || 0,
    account: window.currentActiveAccount || 'sub',
  };
}

function _renderAutoTradeToggleBtn(enabled, activeCount = null, maxConc = null) {
  window.mmAutoTradeEnabled = !!enabled;
  const btn = document.getElementById('btnAutoTradeToggle');
  if (!btn) return;
  if (enabled) {
    const slotStr = (activeCount !== null && maxConc !== null) ? ` (${activeCount}/${maxConc})` : '';
    btn.textContent = `🤖 Auto: ON${slotStr}`;
    btn.style.background = 'rgba(16, 185, 129, 0.22)';
    btn.style.borderColor = '#10b981';
    btn.style.color = '#34d399';
    btn.style.boxShadow = '0 0 12px rgba(16, 185, 129, 0.35)';
  } else {
    btn.textContent = '🤖 Auto: OFF';
    btn.style.background = 'rgba(15, 23, 42, 0.8)';
    btn.style.borderColor = 'rgba(148, 163, 184, 0.35)';
    btn.style.color = '#94a3b8';
    btn.style.boxShadow = 'none';
  }
}

let _lastSyncedAutoFilterJson = '';
async function syncAutoTradeFiltersIfEnabled() {
  if (!window.mmAutoTradeEnabled) return;
  const payload = _getCurrentMmFilterPayload();
  const jsonStr = JSON.stringify(payload);
  if (jsonStr === _lastSyncedAutoFilterJson) return;
  _lastSyncedAutoFilterJson = jsonStr;
  try {
    await ApiService.toggleAutoTrade(payload);
  } catch (e) { /* ignore */ }
}
window.syncAutoTradeFiltersIfEnabled = syncAutoTradeFiltersIfEnabled;

let _autoTradePollTimer = null;
async function pollAutoTradeStatus() {
  try {
    const res = await ApiService.getAutoTradeStatus();
    if (res && res.success) {
      _renderAutoTradeToggleBtn(res.enabled, res.active_count, res.max_concurrent);
      window.mmAutoWaitingMap = res.waiting_map || {};
      window.mmPausedCountdownMap = res.paused_countdown_map || {};
      if (typeof updateStrikesTableActiveTradeStatus === 'function') {
        updateStrikesTableActiveTradeStatus();
      }
      if (Object.keys(window.mmPausedCountdownMap).length > 0 && typeof renderActiveMmTrades === 'function' && Array.isArray(mmActiveTradesCache)) {
        renderActiveMmTrades(mmActiveTradesCache);
      }
      if (res.enabled && !_autoTradePollTimer) {
        _autoTradePollTimer = setInterval(pollAutoTradeStatus, 2000);
      } else if (!res.enabled && _autoTradePollTimer) {
        clearInterval(_autoTradePollTimer);
        _autoTradePollTimer = null;
      }
    }
  } catch (e) { /* ignore transient poll errors */ }
}
window.pollAutoTradeStatus = pollAutoTradeStatus;

async function toggleAutoTradeMode() {
  const nextState = !window.mmAutoTradeEnabled;
  const payload = { enabled: nextState, ..._getCurrentMmFilterPayload() };
  _lastSyncedAutoFilterJson = JSON.stringify(_getCurrentMmFilterPayload());
  try {
    const res = await ApiService.toggleAutoTrade(payload);
    if (res && res.success) {
      _renderAutoTradeToggleBtn(res.enabled);
      if (res.enabled) {
        showToast('🤖 Auto Trade Mode ENABLED! Monitoring qualified strikes...', 'success');
        pollAutoTradeStatus();
      } else {
        window.mmAutoWaitingMap = {};
        window.mmPausedCountdownMap = {};
        showToast('🤖 Auto Trade Mode DISABLED.', 'normal');
        if (_autoTradePollTimer) {
          clearInterval(_autoTradePollTimer);
          _autoTradePollTimer = null;
        }
        if (typeof updateStrikesTableActiveTradeStatus === 'function') {
          updateStrikesTableActiveTradeStatus();
        }
      }
    }
  } catch (e) {
    showToast(`Auto Trade toggle error: ${e.message}`, 'error');
  }
}
window.toggleAutoTradeMode = toggleAutoTradeMode;

/**
 * Saves User Profile (Traded Lot Sizes, Fixed Amount, Cost-to-Cost ticks) & Telegram settings to .env
 */
async function saveProfileSettingsFromModal() {
  const lotBtc = Math.max(1, parseInt(document.getElementById('profileLotSizeBtc')?.value || '1'));
  const lotEth = Math.max(1, parseInt(document.getElementById('profileLotSizeEth')?.value || '1'));
  const c2cTicks = Math.max(0, parseInt(document.getElementById('profileCostToCostTicks')?.value || '2'));
  const sizingMode = document.getElementById('profileSizingMode')?.value || 'fixed_lot';
  const fixedAmtInr = Math.max(1, parseFloat(document.getElementById('profileFixedAmountInr')?.value || '100') || 100);
  const markCapEnabled = document.getElementById('profileMarkCapEnabled')?.checked !== false;
  const markCapPctInput = Math.min(150, Math.max(10, parseFloat(document.getElementById('profileMarkCapPct')?.value || '90') || 90));
  const buyMarkCapPct = Number((markCapPctInput / 100).toFixed(2));
  const edgeGuardEnabled = document.getElementById('profileEdgeGuardEnabled')?.checked !== false;
  const edgePausePct = Math.max(0, parseFloat(document.getElementById('profileEdgePausePct')?.value ?? '20') || 0);
  const edgeResumePct = Math.max(edgePausePct, parseFloat(document.getElementById('profileEdgeResumePct')?.value ?? '50') || edgePausePct);
  const tickGuardEnabled = document.getElementById('profileTickGuardEnabled')?.checked !== false;
  const tickPauseTicks = Math.max(0, parseFloat(document.getElementById('profileTickPauseTicks')?.value ?? '4') || 0);
  const tickResumeTicks = Math.max(tickPauseTicks, parseFloat(document.getElementById('profileTickResumeTicks')?.value ?? '8') || tickPauseTicks);
  const autoSizingMode = document.getElementById('profileAutoSizingMode')?.value || 'fixed_amount';
  const autoFixedAmtInr = Math.max(1, parseFloat(document.getElementById('profileAutoFixedAmountInr')?.value || '100') || 100);
  const autoLotBtc = Math.max(1, parseInt(document.getElementById('profileAutoLotSizeBtc')?.value || '50'));
  const autoLotEth = Math.max(1, parseInt(document.getElementById('profileAutoLotSizeEth')?.value || '10'));
  const autoWaitSec = Math.max(0, parseInt(document.getElementById('profileAutoWaitSec')?.value ?? '10'));
  const autoMaxConc = Math.max(1, parseInt(document.getElementById('profileAutoMaxConcurrent')?.value || '5'));
  const autoCooldownSec = Math.max(0, parseInt(document.getElementById('profileAutoCooldownSec')?.value ?? '60'));
  const autoPausedCancelSec = Math.max(0, parseInt(document.getElementById('profileAutoPausedCancelSec')?.value ?? '180'));
  const autoPausedStopPartial = document.getElementById('profileAutoPausedStopPartial')?.checked === true;
  const pingpongEnabled = document.getElementById('profilePingPongEnabled')?.checked !== false;
  const pingpongMaxMoves = Math.max(2, parseInt(document.getElementById('profilePingPongMaxMoves')?.value || '3'));
  const pingpongWindowSec = Math.max(3, parseInt(document.getElementById('profilePingPongWindowSec')?.value || '15'));
  const pingpongFreezeSec = Math.max(5, parseInt(document.getElementById('profilePingPongFreezeSec')?.value || '45'));
  const pingpongDropSecondBid = document.getElementById('profilePingPongDropSecondBid')?.checked !== false;

  const token = document.getElementById('tgModalBotToken')?.value.trim();
  const chatId = document.getElementById('tgModalChatId')?.value.trim();
  const sec = parseInt(document.getElementById('tgModalNotifySec')?.value || '200');
  const enabled = document.getElementById('tgModalEnabled')?.value === 'true';

  const fb = document.getElementById('tgModalFeedback');

  try {
    const res = await ApiService.saveProfileSettings({
      lot_size_btc: lotBtc,
      lot_size_eth: lotEth,
      cost_to_cost_ticks: c2cTicks,
      sizing_mode: sizingMode,
      fixed_amount_inr: fixedAmtInr,
      mark_cap_enabled: markCapEnabled,
      buy_mark_cap_pct: buyMarkCapPct,
      edge_guard_enabled: edgeGuardEnabled,
      edge_pause_pct: edgePausePct,
      edge_resume_pct: edgeResumePct,
      tick_guard_enabled: tickGuardEnabled,
      tick_pause_ticks: tickPauseTicks,
      tick_resume_ticks: tickResumeTicks,
      auto_sizing_mode: autoSizingMode,
      auto_fixed_amount_inr: autoFixedAmtInr,
      auto_lot_size_btc: autoLotBtc,
      auto_lot_size_eth: autoLotEth,
      auto_wait_seconds: autoWaitSec,
      auto_max_concurrent: autoMaxConc,
      auto_cooldown_seconds: autoCooldownSec,
      auto_paused_cancel_sec: autoPausedCancelSec,
      auto_paused_stop_partial: autoPausedStopPartial,
      pingpong_enabled: pingpongEnabled,
      pingpong_max_up_moves: pingpongMaxMoves,
      pingpong_window_sec: pingpongWindowSec,
      pingpong_freeze_sec: pingpongFreezeSec,
      pingpong_drop_second_bid: pingpongDropSecondBid,
      bot_token: token,
      chat_id: chatId,
      notify_secs: sec,
      enabled: enabled
    });

    if (res && res.success) {
      window.profileLotSizeBtc = res.lot_size_btc || lotBtc;
      window.profileLotSizeEth = res.lot_size_eth || lotEth;
      window.profileCostToCostTicks = res.cost_to_cost_ticks !== undefined ? res.cost_to_cost_ticks : c2cTicks;
      window.profileSizingMode = res.sizing_mode || sizingMode;
      window.profileFixedAmountInr = res.fixed_amount_inr || fixedAmtInr;
      window.profileUsdInrRate = res.usd_to_inr_rate || window.profileUsdInrRate || 85;
      if (typeof renderMmTableRows === 'function') {
        renderMmTableRows();
      }

      // Sync criteria strip inputs
      const barSec = document.getElementById('mmInpTgSec');
      if (barSec) barSec.value = sec;
      const barEn = document.getElementById('mmChkTgEnabled');
      if (barEn) barEn.checked = enabled;

      if (res.telegram) {
        updateTgStatusBadges(res.telegram);
      }

      const sizingSummary = window.profileSizingMode === 'fixed_amount'
        ? `Fixed Amount: <strong>₹${window.profileFixedAmountInr}</strong>`
        : `BTC: <strong>${window.profileLotSizeBtc} lot</strong>, ETH: <strong>${window.profileLotSizeEth} lot</strong>`;
      const sizingPlain = window.profileSizingMode === 'fixed_amount'
        ? `Fixed Amount: ₹${window.profileFixedAmountInr}`
        : `BTC: ${window.profileLotSizeBtc} lot, ETH: ${window.profileLotSizeEth} lot`;

      if (fb) {
        fb.style.display = 'block';
        fb.style.background = 'rgba(16, 185, 129, 0.15)';
        fb.style.border = '1px solid rgba(16, 185, 129, 0.4)';
        fb.style.color = '#10b981';
        fb.innerHTML = `✅ Profile &amp; Settings saved to .env! (${sizingSummary}, Cost-to-Cost Buffer: <strong>${window.profileCostToCostTicks} ticks</strong>)`;
      }
      if (typeof showToast === 'function') {
        showToast(`Profile & Settings saved! ${sizingPlain}, C2C Cushion: ${window.profileCostToCostTicks} ticks`, 'success');
      }
    } else {
      if (fb) {
        fb.style.display = 'block';
        fb.style.background = 'rgba(239, 68, 68, 0.15)';
        fb.style.border = '1px solid rgba(239, 68, 68, 0.4)';
        fb.style.color = '#ef4444';
        fb.innerHTML = `❌ Failed to save: ${res?.error || 'Unknown error'}`;
      }
    }
  } catch (e) {
    if (fb) {
      fb.style.display = 'block';
      fb.style.background = 'rgba(239, 68, 68, 0.15)';
      fb.style.border = '1px solid rgba(239, 68, 68, 0.4)';
      fb.style.color = '#ef4444';
      fb.innerHTML = `❌ Error: ${e.message}`;
    }
  }
}

// Backwards-compatibility alias
window.saveTelegramSettingsFromModal = saveProfileSettingsFromModal;

/**
 * Sends a test verification message to Telegram
 */
async function sendTelegramTestAlert() {
  const token = document.getElementById('tgModalBotToken')?.value.trim();
  const chatId = document.getElementById('tgModalChatId')?.value.trim();
  const fb = document.getElementById('tgModalFeedback');
  const btn = document.getElementById('btnTgTest');

  if (fb) {
    fb.style.display = 'block';
    fb.style.background = 'rgba(56, 189, 248, 0.15)';
    fb.style.border = '1px solid rgba(56, 189, 248, 0.4)';
    fb.style.color = '#38bdf8';
    fb.innerHTML = '⏳ Sending test message to Telegram...';
  }

  if (btn) btn.disabled = true;

  try {
    const res = await ApiService.testTelegramAlert({
      bot_token: token,
      chat_id: chatId
    });

    if (res && res.success) {
      if (fb) {
        fb.style.background = 'rgba(16, 185, 129, 0.15)';
        fb.style.border = '1px solid rgba(16, 185, 129, 0.4)';
        fb.style.color = '#10b981';
        fb.innerHTML = '🚀 <strong>Test message delivered successfully to your Telegram chat!</strong>';
      }
      if (typeof showToast === 'function') {
        showToast('Test message sent to Telegram!', 'success');
      }
    } else {
      if (fb) {
        fb.style.background = 'rgba(239, 68, 68, 0.15)';
        fb.style.border = '1px solid rgba(239, 68, 68, 0.4)';
        fb.style.color = '#ef4444';
        fb.innerHTML = `❌ Telegram error: ${res?.error || 'Check Bot Token & Chat ID'}`;
      }
    }
  } catch (e) {
    if (fb) {
      fb.style.background = 'rgba(239, 68, 68, 0.15)';
      fb.style.border = '1px solid rgba(239, 68, 68, 0.4)';
      fb.style.color = '#ef4444';
      fb.innerHTML = `❌ Network Error: ${e.message}`;
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

// Auto-initialize config when script loads
document.addEventListener('DOMContentLoaded', () => {
  initMarketMakingModule();
  pollActiveMmTrades();
  startMmAgingTimer();
  if (!mmTradePollTimer) {
    mmTradePollTimer = setInterval(pollActiveMmTrades, 2500);
  }

  // Delegated click handler on tbody for immediate 1-click fallback response
  const tbody = document.getElementById('mmTbody');
  if (tbody) {
    tbody.addEventListener('click', (e) => {
      const btn = e.target.closest('.mm-btn-1lot');
      if (!btn) return;
      // If button has an inline onclick, the browser already executed it directly; avoid double invocation
      if (btn.hasAttribute('onclick')) return;

      const sym = btn.dataset.symbol || btn.closest('tr')?.dataset?.symbol;
      if (!sym) return;
      const action = btn.dataset.action;
      if (action === 'in-trade') {
        handleActiveTradeBtnClick(sym);
      } else {
        open1LotMmModalBySymbol(sym);
      }
    });
  }
});


// ==============================================================================
// ==============================================================================
// LIVE EXECUTION & SYSTEM LOGS VIEWER MODULE (REAL-TIME SSE STREAMING)
// ==============================================================================
let currentLogsTab = 'mm';
let logsAutoRefreshTimer = null;
let cachedLogsData = null;
let logsEventSource = null;
let logsSearchDebounceTimer = null;

async function openLiveLogsModal() {
  const modal = document.getElementById('liveLogsModal');
  if (!modal) {
    console.error('liveLogsModal element not found');
    return;
  }
  modal.style.display = 'flex';
  modal.classList.add('active');

  try {
    updateLogsToolbarControls();
    await refreshCurrentLogs();
  } catch (err) {
    console.error('Failed to load initial logs:', err);
  }

  // Connect real-time SSE stream
  connectLogsSSE();
}
window.openLiveLogsModal = openLiveLogsModal;

function closeLiveLogsModal() {
  const modal = document.getElementById('liveLogsModal');
  if (modal) {
    modal.style.display = 'none';
    modal.classList.remove('active');
  }
  closeLogsSSE();
}
window.closeLiveLogsModal = closeLiveLogsModal;

function connectLogsSSE() {
  closeLogsSSE();

  if (!window.EventSource) {
    console.warn('EventSource not supported in this browser; falling back to 2s polling.');
    if (!logsAutoRefreshTimer) {
      logsAutoRefreshTimer = setInterval(refreshCurrentLogs, 2000);
    }
    updateSseStatusBadge('polling');
    return;
  }

  updateSseStatusBadge('connecting');

  const searchVal = (document.getElementById('inpFilterLogs')?.value || '').trim();
  const tradeVal = document.getElementById('selLogTradeFilter')?.value || 'ALL';
  const sseUrl = `/api/system/logs/stream?source=${encodeURIComponent(currentLogsTab)}&trade_id=${encodeURIComponent(tradeVal)}&search=${encodeURIComponent(searchVal)}`;

  try {
    logsEventSource = new EventSource(sseUrl);

    logsEventSource.addEventListener('handshake', () => {
      updateSseStatusBadge('connected');
    });

    logsEventSource.onopen = () => {
      updateSseStatusBadge('connected');
    };

    logsEventSource.onmessage = (event) => {
      if (!event || !event.data) return;
      try {
        const item = JSON.parse(event.data);
        if (item && item.text) {
          appendLiveLogLine(item);
        }
      } catch (err) {
        console.warn('Failed to parse SSE payload:', err);
      }
    };

    logsEventSource.onerror = (err) => {
      updateSseStatusBadge('reconnecting');
    };
  } catch (e) {
    console.error('Failed to initialize EventSource:', e);
    updateSseStatusBadge('offline');
  }
}

function closeLogsSSE() {
  if (logsEventSource) {
    try {
      logsEventSource.close();
    } catch (e) { }
    logsEventSource = null;
  }
  if (logsAutoRefreshTimer) {
    clearInterval(logsAutoRefreshTimer);
    logsAutoRefreshTimer = null;
  }
}

function updateSseStatusBadge(state) {
  const badge = document.getElementById('lblSseStatus');
  const dot = document.getElementById('dotSseStatus');
  const txt = document.getElementById('lblSseStatusText');
  if (!badge || !txt) return;

  if (state === 'connected') {
    badge.style.color = '#10b981';
    if (dot) dot.style.background = '#10b981';
    txt.textContent = 'Live SSE';
  } else if (state === 'connecting') {
    badge.style.color = '#38bdf8';
    if (dot) dot.style.background = '#38bdf8';
    txt.textContent = 'Connecting...';
  } else if (state === 'reconnecting') {
    badge.style.color = '#f59e0b';
    if (dot) dot.style.background = '#f59e0b';
    txt.textContent = 'Reconnecting...';
  } else if (state === 'polling') {
    badge.style.color = '#a855f7';
    if (dot) dot.style.background = '#a855f7';
    txt.textContent = 'Polling (2s)';
  } else {
    badge.style.color = '#64748b';
    if (dot) dot.style.background = '#64748b';
    txt.textContent = 'Offline';
  }
}

function appendLiveLogLine(item) {
  const container = document.getElementById('logsConsoleContainer');
  if (!container) return;

  // If trade filter is active, verify match
  const selectedTradeId = document.getElementById('selLogTradeFilter')?.value || 'ALL';
  if (currentLogsTab === 'mm' && selectedTradeId !== 'ALL') {
    const itemTid = item.trade_id || '';
    if (itemTid !== selectedTradeId && !itemTid.endsWith(selectedTradeId) && !selectedTradeId.endsWith(itemTid)) {
      return;
    }
  }

  // If text search filter is active, verify match across text, symbol, trade_id
  const filterText = (document.getElementById('inpFilterLogs')?.value || '').toLowerCase().trim();
  if (filterText) {
    const txt = (item.text || '').toLowerCase();
    const sym = (item.symbol || '').toLowerCase();
    const tid = (item.trade_id || '').toLowerCase();
    const st = (item.status || '').toLowerCase();
    if (!txt.includes(filterText) && !sym.includes(filterText) && !tid.includes(filterText) && !st.includes(filterText)) {
      return;
    }
  }

  // Clear any placeholder message (e.g. "Loading..." or "No log records...")
  const firstChild = container.firstElementChild;
  if (firstChild && firstChild.style && firstChild.style.fontStyle === 'italic') {
    container.innerHTML = '';
  }

  const lineHtml = formatSingleLogLine(item);
  const tempDiv = document.createElement('div');
  tempDiv.innerHTML = lineHtml;
  while (tempDiv.firstChild) {
    container.appendChild(tempDiv.firstChild);
  }

  // Store into in-memory cache so client-side filter includes this item
  if (cachedLogsData) {
    if (item.source === 'mm' || item.is_mm) {
      if (!cachedLogsData.mm_logs) cachedLogsData.mm_logs = [];
      cachedLogsData.mm_logs.push(item);
    } else if (item.source === 'server') {
      if (!cachedLogsData.server_logs) cachedLogsData.server_logs = [];
      cachedLogsData.server_logs.push(item.text);
    } else if (item.source === 'tunnel' || item.is_tunnel) {
      if (!cachedLogsData.tunnel_logs) cachedLogsData.tunnel_logs = [];
      cachedLogsData.tunnel_logs.push(item.text);
    }
  }

  // Update count
  const countEl = document.getElementById('lblLogsCount');
  if (countEl) {
    const lines = container.querySelectorAll('.log-line');
    countEl.textContent = `Showing ${lines.length.toLocaleString()} entries (Live SSE)`;
  }

  // Update timestamp
  const tsEl = document.getElementById('lblLogsTimestamp');
  if (tsEl) {
    tsEl.textContent = `Updated: ${new Date().toLocaleTimeString()} (Real-Time)`;
  }

  // Auto-scroll
  const chkScroll = document.getElementById('chkAutoScrollLogs');
  if (chkScroll && chkScroll.checked) {
    container.scrollTop = container.scrollHeight;
  }

  // Live SSE update: If log indicates a trade cycle concluded or was cancelled, update dropdown immediately
  const itemTxt = item.text || '';
  if (itemTxt.includes('Final State:') || itemTxt.includes('MM cycle ended') || itemTxt.includes('Cancellation / Stop') || itemTxt.includes('COMPLETE!')) {
    const rawTid = item.trade_id || (itemTxt.match(/\[MM-([a-zA-Z0-9]+)\]/)?.[1]);
    if (rawTid && cachedLogsData && Array.isArray(cachedLogsData.trades_list)) {
      const matchTrade = cachedLogsData.trades_list.find(t =>
        t.trade_id === rawTid || (t.trade_id && (t.trade_id.endsWith(rawTid) || rawTid.endsWith(t.trade_id)))
      );
      if (matchTrade) {
        matchTrade.status = 'history';
        if (itemTxt.includes('CANCEL')) {
          matchTrade.state = 'CANCELLED';
        } else if (itemTxt.includes('PROFIT')) {
          matchTrade.state = 'COMPLETED_PROFIT';
        } else if (itemTxt.includes('COST')) {
          matchTrade.state = 'COMPLETED_COST';
        } else {
          matchTrade.state = 'HISTORICAL';
        }
        updateTradeFilterDropdown(cachedLogsData.trades_list);
      }
    }
  }
}

function toggleLogsAutoRefresh() {
  connectLogsSSE();
}
window.toggleLogsAutoRefresh = toggleLogsAutoRefresh;

function switchLogsTab(tab) {
  currentLogsTab = tab;
  ['tabLogsMM', 'tabLogsServer', 'tabLogsTunnel'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.classList.remove('active');
  });

  const activeTabBtn = document.getElementById(tab === 'mm' ? 'tabLogsMM' : (tab === 'server' ? 'tabLogsServer' : 'tabLogsTunnel'));
  if (activeTabBtn) activeTabBtn.classList.add('active');

  updateLogsToolbarControls();
  renderLogsContent();
  refreshCurrentLogs();
  connectLogsSSE();
}
window.switchLogsTab = switchLogsTab;

function updateLogsToolbarControls() {
  const selTrade = document.getElementById('selLogTradeFilter');
  if (selTrade) {
    selTrade.style.display = (currentLogsTab === 'mm') ? 'inline-block' : 'none';
  }
  const banner = document.getElementById('tunnelUrlBanner');
  if (banner) {
    if (currentLogsTab === 'tunnel' && cachedLogsData && cachedLogsData.tunnel_url) {
      banner.style.display = 'flex';
      const link = document.getElementById('linkTunnelUrl');
      const openBtn = document.getElementById('btnOpenTunnelUrl');
      if (link) {
        link.href = cachedLogsData.tunnel_url;
        link.textContent = cachedLogsData.tunnel_url;
      }
      if (openBtn) {
        openBtn.href = cachedLogsData.tunnel_url;
      }
    } else {
      banner.style.display = 'none';
    }
  }
}

async function onLogsLimitChange() {
  await refreshCurrentLogs();
  connectLogsSSE();
}
window.onLogsLimitChange = onLogsLimitChange;

async function onLogTradeFilterChange() {
  renderLogsContent();
  connectLogsSSE();
}
window.onLogTradeFilterChange = onLogTradeFilterChange;

function downloadCurrentLogFile() {
  const url = ApiService.getLogsDownloadUrl(currentLogsTab);
  const a = document.createElement('a');
  a.href = url;
  a.download = '';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  if (typeof showToast === 'function') {
    showToast(`Downloading full ${currentLogsTab.toUpperCase()} log file...`, 'info');
  }
}
window.downloadCurrentLogFile = downloadCurrentLogFile;

async function refreshCurrentLogs() {
  try {
    const limitEl = document.getElementById('selLogsLimit');
    const limitVal = limitEl ? parseInt(limitEl.value, 10) : 1000;
    const searchVal = (document.getElementById('inpFilterLogs')?.value || '').trim();
    const tradeVal = document.getElementById('selLogTradeFilter')?.value || 'ALL';

    const res = await ApiService.getSystemLogs(currentLogsTab, limitVal, searchVal, tradeVal);
    if (res && res.success) {
      cachedLogsData = res;
      updateTradeFilterDropdown(res.trades_list || res.mm_logs || []);
      updateLogsToolbarControls();
      renderLogsContent();
      const tsEl = document.getElementById('lblLogsTimestamp');
      if (tsEl) tsEl.textContent = `Updated: ${res.timestamp || new Date().toLocaleTimeString()}`;
    } else {
      const container = document.getElementById('logsConsoleContainer');
      if (container && (!cachedLogsData || !cachedLogsData.mm_logs)) {
        container.innerHTML = `<div style="color: #ef4444; font-style: italic; padding: 20px; text-align: center;">⚠️ Error: ${escapeLogHtml(res?.error || 'Failed to load logs')}. Please restart server.py.</div>`;
      }
    }
  } catch (err) {
    console.error('Error fetching system logs:', err);
    const container = document.getElementById('logsConsoleContainer');
    if (container && (!cachedLogsData || !cachedLogsData.mm_logs)) {
      container.innerHTML = `<div style="color: #ef4444; font-style: italic; padding: 20px; text-align: center;">⚠️ Connection error: ${escapeLogHtml(err.message)}.</div>`;
    }
  }
}
window.refreshCurrentLogs = refreshCurrentLogs;

function formatTradeTimestamp(createdAt, sortTimestamp) {
  let d = null;
  if (sortTimestamp && Number(sortTimestamp) > 0) {
    d = new Date(Number(sortTimestamp) * 1000);
  } else if (createdAt) {
    const cleanStr = String(createdAt).replace(" ", "T");
    d = new Date(cleanStr);
  }
  if (!d || isNaN(d.getTime())) return "";

  const now = new Date();
  const isToday = d.toDateString() === now.toDateString();
  const yday = new Date(now);
  yday.setDate(now.getDate() - 1);
  const isYesterday = d.toDateString() === yday.toDateString();

  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const timeStr = `${hh}:${mm}`;

  if (isToday) {
    return `Today ${timeStr}`;
  } else if (isYesterday) {
    return `Yday ${timeStr}`;
  } else {
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const mon = months[d.getMonth()];
    const day = d.getDate();
    return `${mon} ${day} ${timeStr}`;
  }
}
window.formatTradeTimestamp = formatTradeTimestamp;

function isTradeActuallyActive(item) {
  if (!item) return false;
  const state = (item.state || "").toUpperCase();
  if (["CANCELLED", "COMPLETED_PROFIT", "COMPLETED_COST", "STOPPED", "ERROR", "REJECTED_MAX_OI"].includes(state)) {
    return false;
  }
  if (item.is_running === false) {
    return false;
  }
  if (item.status === "history") {
    return false;
  }
  return item.status === "active" || ["ACTIVE", "BUY_OPEN", "BUY_PLACED", "SELL_OPEN", "SELL_PLACED", "DUAL_ACTIVE"].includes(state);
}
window.isTradeActuallyActive = isTradeActuallyActive;

function formatTradeDropdownLabel(item) {
  const tid = item.trade_id || "";
  const shortTid = tid.slice(-6) || tid;
  const sym = item.symbol || "Option";
  const state = (item.state || "").toUpperCase();
  const isActive = isTradeActuallyActive(item);
  const pnl = parseFloat(item.realized_pnl) || 0.0;
  const timeLabel = formatTradeTimestamp(item.created_at, item.sort_timestamp);

  let badge = "";
  if (isActive) {
    badge = "⚡ LIVE";
  } else if (pnl < -0.00001) {
    const lossStr = Math.abs(pnl).toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
    badge = `🔴 [LOSS -$${lossStr}]`;
  } else if (pnl > 0.00001 || state === "COMPLETED_PROFIT") {
    const pnlStr = pnl > 0 ? `+$${pnl.toFixed(4).replace(/0+$/, "").replace(/\.$/, "")}` : "PROFIT";
    badge = `🟢 [${pnlStr}]`;
  } else if (state === "COMPLETED_COST" || (Math.abs(pnl) < 1e-6 && state.includes("COST"))) {
    badge = "⚪ [C2C]";
  } else if (state === "CANCELLED" || state.includes("CANCEL")) {
    badge = "🔴 [CANCEL]";
  } else if (state.includes("STOP") || state.includes("EXIT")) {
    badge = "⚠️ [STOPPED]";
  } else {
    badge = "⚪ [HIST]";
  }

  const parts = [badge, sym, `(${shortTid})`];
  if (timeLabel) {
    parts.push(`• ${timeLabel}`);
  }
  return parts.join(" ");
}
window.formatTradeDropdownLabel = formatTradeDropdownLabel;

function updateTradeFilterDropdown(tradesList) {
  const sel = document.getElementById("selLogTradeFilter");
  if (!sel) return;
  const currentVal = sel.value;

  // Deduplicate by trade_id and short hex suffix
  const tradeMap = new Map();
  (tradesList || []).forEach(item => {
    const tid = item.trade_id || (item.text && item.text.match(/\[MM-([a-zA-Z0-9]+)\]/)?.[1]);
    if (!tid) return;
    const shortTid = tid.slice(-6);
    const existing = tradeMap.get(shortTid);
    if (!existing || (tid.length > (existing.trade_id || "").length)) {
      tradeMap.set(shortTid, item);
    }
  });

  const allTrades = Array.from(tradeMap.values());
  // Sort: active trades first, then sort_timestamp / created_at descending (newest first)
  allTrades.sort((a, b) => {
    const aActive = isTradeActuallyActive(a) ? 1 : 0;
    const bActive = isTradeActuallyActive(b) ? 1 : 0;
    if (aActive !== bActive) return bActive - aActive;

    const parseTs = (t) => {
      if (t.sort_timestamp && Number(t.sort_timestamp) > 0) return Number(t.sort_timestamp);
      if (t.created_at) {
        const d = new Date(String(t.created_at).replace(" ", "T"));
        if (!isNaN(d.getTime())) return d.getTime() / 1000;
      }
      return 0;
    };
    return parseTs(b) - parseTs(a);
  });

  const activeTrades = allTrades.filter(t => isTradeActuallyActive(t));
  const historyTrades = allTrades.filter(t => !isTradeActuallyActive(t));

  let html = `<option value="ALL">📋 All MM Trades (${allTrades.length})</option>`;

  if (activeTrades.length > 0) {
    html += `<optgroup label="⚡ Live Active Trades (${activeTrades.length})">`;
    activeTrades.forEach(t => {
      const val = t.trade_id;
      const label = formatTradeDropdownLabel(t);
      html += `<option value="${val}" ${currentVal === val ? 'selected' : ''}>${label}</option>`;
    });
    html += "</optgroup>";
  }

  if (historyTrades.length > 0) {
    html += `<optgroup label="📊 Completed Trades (Newest First) (${historyTrades.length})">`;
    historyTrades.forEach(t => {
      const val = t.trade_id;
      const label = formatTradeDropdownLabel(t);
      html += `<option value="${val}" ${currentVal === val ? 'selected' : ''}>${label}</option>`;
    });
    html += "</optgroup>";
  }

  sel.innerHTML = html;

  // Preserve previous selection if it exists or matches by suffix
  if (currentVal && currentVal !== "ALL") {
    let matchFound = false;
    for (let i = 0; i < sel.options.length; i++) {
      const optVal = sel.options[i].value;
      if (optVal === currentVal || optVal.endsWith(currentVal) || currentVal.endsWith(optVal)) {
        sel.selectedIndex = i;
        matchFound = true;
        break;
      }
    }
    if (!matchFound) {
      sel.value = "ALL";
    }
  }
}

function renderLogsContent() {
  const container = document.getElementById('logsConsoleContainer');
  const countEl = document.getElementById('lblLogsCount');
  if (!container || !cachedLogsData) return;

  const filterText = (document.getElementById('inpFilterLogs')?.value || '').toLowerCase().trim();
  const selectedTradeId = document.getElementById('selLogTradeFilter')?.value || 'ALL';

  let rawLines = [];
  let totalAvailable = 0;

  if (currentLogsTab === 'mm') {
    const list = cachedLogsData.mm_logs || [];
    totalAvailable = cachedLogsData.total_mm_count || list.length;
    rawLines = list
      .filter(item => {
        if (selectedTradeId !== 'ALL') {
          const itemTid = item.trade_id || '';
          if (itemTid !== selectedTradeId && !itemTid.endsWith(selectedTradeId) && !selectedTradeId.endsWith(itemTid)) {
            return false;
          }
        }
        if (filterText) {
          const txt = (item.text || '').toLowerCase();
          const sym = (item.symbol || '').toLowerCase();
          const tid = (item.trade_id || '').toLowerCase();
          const st = (item.status || '').toLowerCase();
          if (!txt.includes(filterText) && !sym.includes(filterText) && !tid.includes(filterText) && !st.includes(filterText)) {
            return false;
          }
        }
        return true;
      })
      .map(item => ({
        type: 'mm',
        trade_id: item.trade_id,
        symbol: item.symbol,
        status: item.status,
        text: item.text
      }));
  } else if (currentLogsTab === 'server') {
    const list = cachedLogsData.server_logs || [];
    totalAvailable = cachedLogsData.total_server_count || list.length;
    rawLines = list
      .filter(line => !filterText || (typeof line === 'string' ? line.toLowerCase().includes(filterText) : JSON.stringify(line).toLowerCase().includes(filterText)))
      .map(line => ({ type: 'server', text: typeof line === 'string' ? line : line.text || JSON.stringify(line) }));
  } else if (currentLogsTab === 'tunnel') {
    const list = cachedLogsData.tunnel_logs || [];
    totalAvailable = cachedLogsData.total_tunnel_count || list.length;
    rawLines = list
      .filter(line => !filterText || (typeof line === 'string' ? line.toLowerCase().includes(filterText) : JSON.stringify(line).toLowerCase().includes(filterText)))
      .map(line => ({ type: 'tunnel', text: typeof line === 'string' ? line : line.text || JSON.stringify(line) }));
  }

  if (countEl) {
    countEl.textContent = `Showing ${rawLines.length.toLocaleString()} of ${totalAvailable.toLocaleString()} entries`;
  }

  if (rawLines.length === 0) {
    container.innerHTML = `<div style="color: #64748b; font-style: italic; padding: 20px; text-align: center;">No log records found for this view.</div>`;
    return;
  }

  const html = rawLines.map(lineItem => formatSingleLogLine(lineItem)).join('');
  container.innerHTML = html;

  const chkScroll = document.getElementById('chkAutoScrollLogs');
  if (chkScroll && chkScroll.checked) {
    container.scrollTop = container.scrollHeight;
  }
}

function onFilterLogsInput() {
  // 1. Instant client-side filtering on loaded logs (0ms latency)
  renderLogsContent();

  // 2. Debounced server-side query across full history + SSE reconnect (350ms)
  if (logsSearchDebounceTimer) clearTimeout(logsSearchDebounceTimer);
  logsSearchDebounceTimer = setTimeout(async () => {
    await refreshCurrentLogs();
    connectLogsSSE();
  }, 350);
}
window.filterDisplayedLogs = onFilterLogsInput;

function formatSingleLogLine(item) {
  let raw = item.text || '';
  let dtPart = '';
  let tagPart = '';
  let rest = raw;

  // Extract [YYYY-MM-DD HH:MM:SS] timestamp if present
  const dtMatch = raw.match(/^\[(\d{4}-\d{2}-\d{2}\s\d{2}:\d{2}:\d{2})\]\s*/);
  if (dtMatch) {
    dtPart = `<span class="log-dt">[${dtMatch[1]}]</span>`;
    rest = rest.slice(dtMatch[0].length);
  } else {
    const tsMatch = raw.match(/^\[(\d{2}:\d{2}:\d{2})\]\s*/);
    if (tsMatch) {
      dtPart = `<span class="log-dt">[${tsMatch[1]}]</span>`;
      rest = rest.slice(tsMatch[0].length);
    }
  }

  // Extract [MM-xxxxxx] trade tag if present
  const mmMatch = rest.match(/^(\[MM-[a-zA-Z0-9]+\])\s*/);
  if (mmMatch) {
    tagPart = `<span class="log-tag">${escapeLogHtml(mmMatch[1])}</span>`;
    rest = rest.slice(mmMatch[0].length);
  }

  // Extract [C-BTC-...] or [P-BTC-...] bracketed symbol if present in rest
  const symBracketMatch = rest.match(/^(\[[CP]-[A-Z]+-[\d\.]+-[\d]+\])\s*/);
  if (symBracketMatch) {
    if (!item.symbol) {
      item.symbol = symBracketMatch[1].slice(1, -1);
    }
    rest = rest.slice(symBracketMatch[0].length);
  }

  // Symbol / Status badge if available in item
  let metaBadge = '';
  if (item.symbol) {
    metaBadge = `<span class="log-sym">${escapeLogHtml(item.symbol)}</span>`;
  }
  if (item.status === 'active') {
    metaBadge += `<span class="log-badge-active">ACTIVE</span>`;
  } else if (item.status === 'history') {
    metaBadge += `<span class="log-badge-hist">HIST</span>`;
  }

  // Keyword highlighting
  let styledRest = escapeLogHtml(rest);
  styledRest = styledRest
    .replace(/(BUY FULLY FILLED|PROFIT EXIT|MARKET \w+ order|Executed \d+\/\d+ lots|Closed \d+ lots @ MARKET)/gi, '<strong class="log-text-green">$1</strong>')
    .replace(/(SELL Exit|Limit BUY|Limit SELL|BUY PEG|SELL PEG|Cost-to-Cost floor|Average Fill)/gi, '<span class="log-text-cyan">$1</span>')
    .replace(/(TWO-WAY ASK PEG|TWO-WAY BID PEG|Adjusting SELL|Manual price override|Notice:)/gi, '<span class="log-text-amber">$1</span>')
    .replace(/(CANCELLED|Cancelled by user|Error placing|failed|REJECTED)/gi, '<span class="log-text-red">$1</span>');

  return `<div class="log-line">${dtPart}${metaBadge}${tagPart}${styledRest}</div>`;
}

function clearLogsViewer() {
  const container = document.getElementById('logsConsoleContainer');
  if (container) {
    container.innerHTML = `<div style="color: #64748b; font-style: italic; padding: 20px; text-align: center;">Console view cleared. Click Refresh to reload.</div>`;
  }
  const countEl = document.getElementById('lblLogsCount');
  if (countEl) countEl.textContent = '0 log entries';
}
window.clearLogsViewer = clearLogsViewer;

async function copyCurrentLogs() {
  const container = document.getElementById('logsConsoleContainer');
  if (!container) return;
  const text = container.innerText;
  try {
    await navigator.clipboard.writeText(text);
    if (typeof showToast === 'function') {
      showToast('Copied logs to clipboard!', 'success');
    }
  } catch (e) {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
    if (typeof showToast === 'function') {
      showToast('Copied logs to clipboard!', 'success');
    }
  }
}
window.copyCurrentLogs = copyCurrentLogs;

function escapeLogHtml(str) {
  if (!str) return '';
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

async function copyTunnelUrl() {
  const url = cachedLogsData?.tunnel_url;
  if (!url) return;
  try {
    await navigator.clipboard.writeText(url);
    if (typeof showToast === 'function') {
      showToast('Copied public tunnel URL to clipboard!', 'success');
    }
  } catch (e) {
    const ta = document.createElement('textarea');
    ta.value = url;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
    if (typeof showToast === 'function') {
      showToast('Copied public tunnel URL to clipboard!', 'success');
    }
  }
}
window.copyTunnelUrl = copyTunnelUrl;

async function openLiveLogsForTrade(tradeId) {
  if (!tradeId) return;
  await openLiveLogsModal();
  switchLogsTab('mm');
  const sel = document.getElementById('selLogTradeFilter');
  if (sel) {
    const rawTid = String(tradeId).trim();
    let found = false;
    for (let i = 0; i < sel.options.length; i++) {
      const val = sel.options[i].value;
      if (val === rawTid || val.endsWith(rawTid) || rawTid.endsWith(val)) {
        sel.selectedIndex = i;
        found = true;
        break;
      }
    }
    if (!found) {
      sel.value = rawTid;
    }
    renderLogsContent();
    connectLogsSSE();
  }
}
window.openLiveLogsForTrade = openLiveLogsForTrade;

// Global Escape key listener to close Live Logs modal
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    const modal = document.getElementById('liveLogsModal');
    if (modal && modal.style.display !== 'none') {
      closeLiveLogsModal();
    }
  }
});

