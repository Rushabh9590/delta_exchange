/**
 * ==============================================================================
 * DELTA EXCHANGE - REST API CLIENT
 * Centralized API communication layer for Dashboard, Positions, Tickers, Multi-Leg
 * ==============================================================================
 */

// Automatically attach credentials (e.g. Cloudflare Access CF_Authorization cookies) and a timeout to prevent hanging fetches during tab sleep
(function() {
  const _origFetch = window.fetch;
  window.fetch = function(input, init = {}) {
    const opts = { ...init };
    const urlStr = typeof input === 'string' ? input : (input && input.url ? input.url : '');
    const customTimeout = opts.timeoutMs;
    delete opts.timeoutMs;
    const timeoutMs = customTimeout || (urlStr.includes('/api/mm/strikes') || urlStr.includes('/api/options/chain') || urlStr.includes('/api/system/logs') ? 25000 : 10000);
    if (!opts.credentials) {
      opts.credentials = 'include';
    }
    // Attach default timeout if no custom signal is provided
    if (!opts.signal && typeof AbortController !== 'undefined') {
      const controller = new AbortController();
      opts.signal = controller.signal;
      const timeoutId = setTimeout(() => {
        controller.abort(new Error(`Request timed out after ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      return _origFetch.call(this, input, opts).finally(() => {
        clearTimeout(timeoutId);
      });
    }
    return _origFetch.call(this, input, opts);
  };
})();

const ApiService = {
  /**
   * Fetches consolidated dashboard data (wallet + positions + orders + summary)
   */
  async getDashboard(account = null) {
    const acct = (account || window.currentActiveAccount || '').toLowerCase();
    const url = acct ? `/api/dashboard?account=${encodeURIComponent(acct)}` : '/api/dashboard';
    const res = await fetch(url);
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        const errJson = await res.json();
        if (errJson && errJson.error) msg = errJson.error;
      } catch (e) {}
      throw new Error(msg);
    }
    return await res.json();
  },

  /**
   * Fetches live ticker quote for high-frequency price streaming
   * @param {string} underlyingOrSymbol - e.g. 'BTC', 'ETH' or 'C-BTC-89200-051026'
   */
  async getTicker(underlyingOrSymbol = 'BTC') {
    const isFullSymbol = underlyingOrSymbol.includes('-') || underlyingOrSymbol.endsWith('USD');
    const param = isFullSymbol ? `symbol=${encodeURIComponent(underlyingOrSymbol)}` : `underlying=${encodeURIComponent(underlyingOrSymbol)}`;
    const res = await fetch(`/api/ticker?${param}`);
    return await res.json();
  },

  /**
   * Fetches live ticker quotes for multiple symbols in batch
   * @param {Array<string>} symbols
   */
  async getBatchTickers(symbols = []) {
    if (!symbols || symbols.length === 0) return { success: true, tickers: {} };
    try {
      const res = await fetch(`/api/tickers/batch?symbols=${encodeURIComponent(symbols.join(','))}`);
      if (res.ok) {
        return await res.json();
      }
    } catch (e) {}

    // Fallback: parallel fetch for individual symbols
    const results = {};
    await Promise.all(symbols.map(async (s) => {
      try {
        const d = await this.getTicker(s);
        if (d && d.success) {
          results[s.toUpperCase()] = {
            symbol: s.toUpperCase(),
            ltp: d.ltp,
            mark_price: d.mark_price,
            bid: d.futures_price || d.ltp,
            ask: d.futures_price || d.ltp,
            source: d.source || 'rest'
          };
        }
      } catch (err) {}
    }));
    return { success: true, tickers: results };
  },

  /**
   * Fetches available option expiries, strikes, and contract specifications
   * @param {string} underlying - e.g. 'BTC', 'ETH'
   */
  async getOptionsExpiries(underlying = 'BTC') {
    const res = await fetch(`/api/options/expiries?underlying=${encodeURIComponent(underlying)}`);
    return await res.json();
  },

  /**
   * Fetches full option chain matrix for underlying and expiry
   * @param {string} underlying - e.g. 'BTC', 'ETH'
   * @param {string} expiry - e.g. '051026'
   */
  async getOptionChain(underlying = 'BTC', expiry = '') {
    const expParam = expiry ? `&expiry=${encodeURIComponent(expiry)}` : '';
    try {
      const res = await fetch(`/api/options/chain?underlying=${encodeURIComponent(underlying)}${expParam}`);
      if (res.ok) {
        const text = await res.text();
        if (text.startsWith('{')) {
          const data = JSON.parse(text);
          if (data && data.success) return data;
        }
      }
    } catch (e) {}

    // Fallback: Construct option chain directly from expiries metadata
    try {
      const expData = await this.getOptionsExpiries(underlying);
      if (expData && expData.success) {
        const expiries = expData.expiries || [];
        const selExp = expiry || (expiries[0]?.expiry || '');
        const expObj = expiries.find(e => e.expiry === selExp) || expiries[0] || {};
        const strikes = expObj.strikes || [];
        const spot = expData.spot_price || expData.underlying_price || 0;

        const chain = strikes.map(s => {
          return {
            strike: s,
            is_atm: (s === (expObj.atm_strike || expData.atm_strike)),
            call: {
              symbol: `C-${underlying}-${s}-${selExp}`,
              contract_type: 'call',
              strike: s,
              expiry: selExp,
              is_itm: (spot > 0 && s < spot),
              contract_value: expData.contract_value || (underlying === 'BTC' ? 0.001 : 0.01),
              ltp: null,
              mark_price: null
            },
            put: {
              symbol: `P-${underlying}-${s}-${selExp}`,
              contract_type: 'put',
              strike: s,
              expiry: selExp,
              is_itm: (spot > 0 && s > spot),
              contract_value: expData.contract_value || (underlying === 'BTC' ? 0.001 : 0.01),
              ltp: null,
              mark_price: null
            }
          };
        });

        return {
          success: true,
          underlying: underlying,
          selected_expiry: selExp,
          spot_price: spot,
          atm_strike: expObj.atm_strike || expData.atm_strike,
          contract_value: expData.contract_value || (underlying === 'BTC' ? 0.001 : 0.01),
          expiries: expiries,
          chain: chain,
          total_strikes: chain.length
        };
      }
    } catch (err) {
      console.error('Fallback option chain error:', err);
    }
    return { success: false, error: 'Failed to load option chain' };
  },

  /**
   * Searches available tradable products
   */
  async searchProducts(underlying = '', contractType = '', query = '') {
    const params = new URLSearchParams();
    if (underlying) params.append('underlying', underlying);
    if (contractType) params.append('contract_type', contractType);
    if (query) params.append('q', query);
    const res = await fetch(`/api/products/search?${params.toString()}`);
    return await res.json();
  },

  /**
   * Executes all legs of a multi-leg strategy simultaneously
   * @param {Array} legs - Array of leg objects
   */
  async executeMultiLeg(legs) {
    const res = await fetch('/api/orders/multi-leg', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ legs })
    });
    return await res.json();
  },

  /**
   * Executes a single manual order
   */
  async executeSingleOrder(orderData) {
    const res = await fetch('/api/orders/single', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(orderData)
    });
    return await res.json();
  },

  /**
   * Squares off a single open position at market price
   * @param {string|number} productId
   * @param {string} symbol
   */
  async squareOffPosition(productId, symbol, account) {
    const acct = (account || window.currentActiveAccount || 'sub').toLowerCase();
    const res = await fetch('/api/orders/square-off', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ product_id: productId, symbol: symbol, account: acct })
    });
    return await res.json();
  },

  /**
   * Squares off all open positions simultaneously at market
   */
  async squareOffAllPositions(account) {
    const acct = (account || window.currentActiveAccount || 'sub').toLowerCase();
    const res = await fetch('/api/orders/square-off-all', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account: acct })
    });
    return await res.json();
  },

  /**
   * Fetches all live/open working orders on Delta Exchange
   */
  async getLiveOrders(account) {
    const acct = (account || window.currentActiveAccount || 'sub').toLowerCase();
    const res = await fetch(`/api/orders/live?account=${encodeURIComponent(acct)}`);
    return await res.json();
  },

  /**
   * Cancels a single live open order
   */
  async cancelLiveOrder(orderId, productId, account) {
    const acct = (account || window.currentActiveAccount || 'sub').toLowerCase();
    const res = await fetch('/api/orders/cancel', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ order_id: orderId, product_id: productId, account: acct })
    });
    return await res.json();
  },

  /**
   * Modifies an existing open order's limit price or quantity on Delta Exchange
   */
  async editLiveOrder(orderId, productId, { limitPrice, size, account } = {}) {
    const acct = (account || window.currentActiveAccount || 'sub').toLowerCase();
    const payload = {
      order_id: orderId,
      product_id: productId,
      account: acct
    };
    if (limitPrice !== undefined && limitPrice !== null) payload.limit_price = limitPrice;
    if (size !== undefined && size !== null) payload.size = size;

    const res = await fetch('/api/orders/edit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    return await res.json();
  },

  /**
   * Cancels all live open orders in 1 click
   */
  async cancelAllLiveOrders(account) {
    const acct = (account || window.currentActiveAccount || 'sub').toLowerCase();
    const res = await fetch('/api/orders/cancel-all', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account: acct })
    });
    return await res.json();
  },

  /**
   * Fetches master scrips sync status
   */
  async getMasterStatus() {
    const res = await fetch('/api/master/status');
    return await res.json();
  },

  /**
   * Triggers immediate download & sync of master scrips from Delta Exchange
   */
  async refreshMasterScrips() {
    const res = await fetch('/api/master/refresh', { method: 'POST' });
    return await res.json();
  },

  /**
   * Fetches market making evaluated strikes
   */
  async getMarketMakingStrikes(params = {}) {
    const q = new URLSearchParams();
    if (params.underlying) q.set('underlying', params.underlying);
    if (params.expiry) q.set('expiry', params.expiry);
    if (params.min_bid !== undefined && params.min_bid !== '') q.set('min_bid', params.min_bid);
    if (params.min_ticks !== undefined && params.min_ticks !== '') q.set('min_ticks', params.min_ticks);
    if (params.min_edge !== undefined && params.min_edge !== '') q.set('min_edge', params.min_edge);
    if (params.min_oi_btc !== undefined && params.min_oi_btc !== '') q.set('min_oi_btc', params.min_oi_btc);
    if (params.min_oi_eth !== undefined && params.min_oi_eth !== '') q.set('min_oi_eth', params.min_oi_eth);
    const res = await fetch(`/api/mm/strikes?${q.toString()}`);
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        const errJson = await res.json();
        if (errJson && errJson.error) msg = errJson.error;
      } catch (e) {}
      throw new Error(msg);
    }
    return await res.json();
  },

  /**
   * Fetches default market making configuration
   */
  async getMarketMakingConfig() {
    const res = await fetch('/api/mm/config');
    return await res.json();
  },

  async saveMarketMakingConfig(cfg) {
    const res = await fetch('/api/mm/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(cfg || {})
    });
    return await res.json();
  },

  /**
   * Fetches current account status ('main' or 'sub') and balances
   */
  async getAccountStatus() {
    const res = await fetch('/api/account/status');
    return await res.json();
  },

  /**
   * Switches active account between 'main' and 'sub'
   */
  async switchAccount(account = 'main') {
    const res = await fetch('/api/account/switch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account })
    });
    return await res.json();
  },

  /**
   * Starts a 1-lot Market Making cycle
   */
  async startMMTrade(tradeData = {}) {
    const res = await fetch('/api/mm/trade/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(tradeData)
    });
    return await res.json();
  },

  /**
   * Fetches all active MM trade cycles
   */
  async getActiveMMTrades() {
    const res = await fetch('/api/mm/trade/active');
    return await res.json();
  },

  /**
   * Uploads/updates the limit price of an active MM trade
   */
  async uploadMMPrice(tradeId, price, side = null) {
    const payload = { trade_id: tradeId, price };
    if (side) payload.side = side;
    const res = await fetch('/api/mm/trade/upload-price', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    return await res.json();
  },

  /**
   * Resumes dynamic two-way floating peg (clears manual override)
   */
  async resumeMMPeg(tradeId, side = null) {
    const payload = { trade_id: tradeId };
    if (side) payload.side = side;
    const res = await fetch('/api/mm/trade/resume-peg', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    return await res.json();
  },

  /**
   * Stops only the BUY leg of an active MM trade and lets the SELL exit continue
   */
  async stopMMBuying(tradeId) {
    const res = await fetch('/api/mm/trade/stop-buying', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ trade_id: tradeId })
    });
    return await res.json();
  },

  /**
   * Toggles per-cycle automatic BUY pegging (checked = auto increase/decrease, unchecked = hold steady)
   */
  async setAutoBuyPeg(tradeId, enabled) {
    const res = await fetch('/api/mm/trade/auto-buy-peg', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ trade_id: tradeId, enabled: !!enabled })
    });
    return await res.json();
  },

  async getJournal(params = {}) {
    const q = new URLSearchParams();
    if (params.underlying) q.set('underlying', params.underlying);
    if (params.account) q.set('account', params.account);
    if (params.outcome) q.set('outcome', params.outcome);
    if (params.from) q.set('from', params.from);
    if (params.to) q.set('to', params.to);
    if (params.search) q.set('search', params.search);
    const res = await fetch(`/api/journal?${q.toString()}`);
    return await res.json();
  },

  async saveJournalNote(tradeId, tag, notes) {
    const res = await fetch('/api/journal/note', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ trade_id: tradeId, tag, notes })
    });
    return await res.json();
  },

  getJournalExportUrl(params = {}) {
    const q = new URLSearchParams();
    if (params.underlying) q.set('underlying', params.underlying);
    if (params.account) q.set('account', params.account);
    if (params.outcome) q.set('outcome', params.outcome);
    if (params.from) q.set('from', params.from);
    if (params.to) q.set('to', params.to);
    if (params.search) q.set('search', params.search);
    return `/api/journal/export?${q.toString()}`;
  },

  /**
   * Adds extra BUY lots to an active MM trade to average down cost & update SELL exit
   */
  async addMMLots(tradeId, extraLots, limitPrice = null) {
    const payload = { trade_id: tradeId, extra_lots: extraLots };
    if (limitPrice !== null && limitPrice !== undefined && limitPrice !== '') {
      payload.limit_price = limitPrice;
    }
    const res = await fetch('/api/mm/trade/add-lots', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    return await res.json();
  },

  /**
   * Fetches open orders and executed fills/trades for an active MM trade cycle
   */
  async getMMTradeDetails(tradeId) {
    const res = await fetch(`/api/mm/trade/details?trade_id=${encodeURIComponent(tradeId)}`);
    return await res.json();
  },

  /**
   * Cancels an active MM trade and closes open positions at market
   */
  async cancelMMTrade(tradeId, marketClose = true) {
    const res = await fetch('/api/mm/trade/cancel', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ trade_id: tradeId, market_close: marketClose })
    });
    return await res.json();
  },

  /**
   * Cancels all active MM trades and closes open positions at market in 1 click
   */
  async cancelAllMMTrades(marketClose = true) {
    const res = await fetch('/api/mm/trade/cancel-all', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ market_close: marketClose })
    });
    return await res.json();
  },

  /**
   * Fetches Telegram notification settings and threshold
   */
  async getTelegramConfig() {
    const res = await fetch('/api/telegram/config');
    return await res.json();
  },

  /**
   * Updates Telegram notification settings (threshold seconds, enabled, credentials)
   */
  async saveTelegramConfig(payload = {}) {
    const res = await fetch('/api/telegram/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    return await res.json();
  },

  /**
   * Sends a test verification message to Telegram
   */
  async testTelegramAlert(payload = {}) {
    const res = await fetch('/api/telegram/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    return await res.json();
  },

  /**
   * Fetches User Profile settings (BTC/ETH lot sizes + Cost-to-cost ticks + Telegram settings)
   */
  async getProfileSettings() {
    const res = await fetch(`/api/settings/profile?_t=${Date.now()}`, {
      cache: 'no-store',
      headers: {
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'Pragma': 'no-cache'
      }
    });
    return await res.json();
  },

  /**
   * Saves User Profile settings (BTC/ETH lot sizes + Telegram settings) to .env
   */
  async saveProfileSettings(payload = {}) {
    const res = await fetch('/api/settings/profile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    return await res.json();
  },

  /**
   * Fetches the current margin mode ('PORTFOLIO' / 'ISOLATED')
   */
  async getMarginMode() {
    const res = await fetch('/api/account/margin-mode');
    return await res.json();
  },

  /**
   * Sets the account margin mode ('portfolio' / 'isolated')
   */
  async setMarginMode(mode) {
    const res = await fetch('/api/account/margin-mode', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ margin_mode: mode })
    });
    return await res.json();
  },

  async getAutoTradeStatus() {
    const res = await fetch('/api/mm/auto-trade/status');
    return await res.json();
  },

  async toggleAutoTrade(payload = {}) {
    const res = await fetch('/api/mm/auto-trade/toggle', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    return await res.json();
  },

  /**
   * Fetches real-time and historical execution logs (MM trades, server console, and tunnel)
   */
  async getSystemLogs(source = 'all', limit = 1000, search = '', tradeId = 'ALL') {
    let url = `/api/system/logs?source=${encodeURIComponent(source)}&limit=${encodeURIComponent(limit)}`;
    if (search) url += `&search=${encodeURIComponent(search)}`;
    if (tradeId && tradeId !== 'ALL') url += `&trade_id=${encodeURIComponent(tradeId)}`;
    const res = await fetch(url);
    return await res.json();
  },

  /**
   * Returns download URL for complete raw log files
   */
  getLogsDownloadUrl(source = 'mm') {
    return `/api/system/logs/download?source=${encodeURIComponent(source)}`;
  }
};

