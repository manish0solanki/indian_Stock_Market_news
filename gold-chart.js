/* Gold desk live chart (gold-chart.js): XAUUSDT perpetual candles from Binance, streamed live over Binance's public
   WebSocket (no key, straight from the browser), drawn with TradingView's Lightweight Charts.
   Timeframes 1m · 5m · 15m · 1h · 4h · 1D (remembered). Overlays: 20 and 50 EMA of the chosen timeframe; the 20-day
   high and low; today's typical range (today's open ± half the 14-day average daily range), from XAUUSDT daily bars.
   A countdown under the price label shows the time left in the current candle. Times are shown in IST. Each tick fires a 'gold:tick' event ({ price }) so the page can update its price.
   Price-action layers from gold-smc.js (market structure, order blocks, fair value gaps, equal highs / lows, premium /
   discount, trend by timeframe) can be switched on and off; the 20 EMA is blue while rising and red while falling.
   window.mpGoldChart.mount(hostElement). */
(function () {
  'use strict';
  if (window.mpGoldChart) return;
  const REST = 'https://fapi.binance.com/fapi/v1/klines?symbol=XAUUSDT';
  // Binance moved USD-M futures market streams to /market/ (the old /ws/ path connects but sends nothing).
  // Combined stream: the candle for the timeframe plus every trade, so the last candle moves tick by tick.
  const WS = (tf) => `wss://fstream.binance.com/market/stream?streams=xauusdt@kline_${tf}/xauusdt@aggTrade`;
  const BYBIT = 'wss://stream.bybit.com/v5/public/linear';
  const BYBIT_TF = { '1m': '1', '5m': '5', '15m': '15', '1h': '60', '4h': '240', '1d': 'D' };
  const TFS = [['1m', '1m'], ['5m', '5m'], ['15m', '15m'], ['1h', '1h'], ['4h', '4h'], ['1d', '1D']];
  const IST = 19800; // the chart has no time zones: shift UTC seconds so the axis reads IST
  const store = { get: (k, d) => { try { return localStorage.getItem(k) || d; } catch (e) { return d; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch (e) { /* ignore */ } } };
  const css = (name, fb) => (getComputedStyle(document.documentElement).getPropertyValue(name) || '').trim() || fb;
  const usd = (v) => '$' + Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  function emaOf(rows, n) {
    const m = 2 / (n + 1); let v = null;
    return rows.map((r) => { v = v === null ? r.close : r.close * m + v * (1 - m); return { time: r.time, value: v }; });
  }
  const toBar = (k) => ({ time: Math.floor(k[0] / 1000) + IST, open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +k[5] });
  // Price-action layers (gold-smc.js) and their defaults; the choice is remembered.
  const LAYERS = [['structure', 'Structure (BOS / CHoCH)', true], ['ob', 'Order blocks', true], ['fvg', 'Fair value gaps', false], ['eq', 'EQH / EQL', false], ['pd', 'Premium / discount', false], ['mtf', 'Trend by timeframe', true]];

  function mount(host) {
    if (!host || host.dataset.gcMounted) return;
    host.dataset.gcMounted = '1';
    let tf = store.get('mp-gold-tf', '15m');
    if (!TFS.some(([v]) => v === tf)) tf = '15m';
    host.innerHTML = `
      <div class="gc-head"><h2>Live chart <small>XAU/USDT · Binance · IST</small></h2>
        <div class="gc-tfs" role="tablist">${TFS.map(([v, l]) => `<button type="button" data-tf="${v}">${l}</button>`).join('')}</div></div>
      <div class="gc-layers" role="group" aria-label="Chart layers">${LAYERS.map(([k, l]) => `<button type="button" data-layer="${k}">${l}</button>`).join('')}</div>
      <div class="gc-mtf" data-gc="mtf" hidden></div>
      <div class="gc-box"><div class="gc-chart"></div><div class="gc-cd" hidden></div><div class="gc-msg" hidden></div></div>
      <div class="gc-legend"><span><i style="background:linear-gradient(90deg,#2962ff 50%,#ff5d6c 50%)"></i>20 EMA (blue rising, red falling)</span><span><i style="background:#818cf8"></i>50 EMA</span><span><i class="dash" style="border-color:#2fd27f"></i>20-day high</span><span><i class="dash" style="border-color:#ff5d6c"></i>20-day low</span><span><i class="dash" style="border-color:#a3aec6"></i>Today's typical range</span><span class="gc-live" data-gc="live">connecting…</span></div>`;
    const box = host.querySelector('.gc-chart'), msg = host.querySelector('.gc-msg'), live = host.querySelector('[data-gc="live"]');
    if (!window.LightweightCharts) { msg.hidden = false; msg.textContent = 'The chart library could not load. Refresh to try again.'; return; }
    const LC = window.LightweightCharts;
    const chart = LC.createChart(box, {
      autoSize: true,
      layout: { background: { type: 'solid', color: 'transparent' }, textColor: css('--muted', '#a3aec6'), fontFamily: 'Inter, system-ui, sans-serif' },
      grid: { vertLines: { color: css('--border', '#1f2a46') + '55' }, horzLines: { color: css('--border', '#1f2a46') + '55' } },
      rightPriceScale: { borderColor: css('--border', '#1f2a46') },
      timeScale: { borderColor: css('--border', '#1f2a46'), timeVisible: true, secondsVisible: false },
      crosshair: { mode: LC.CrosshairMode.Normal },
      localization: { priceFormatter: (p) => p.toFixed(2) },
    });
    const candles = chart.addCandlestickSeries({ upColor: '#2fd27f', downColor: '#ff5d6c', wickUpColor: '#2fd27f', wickDownColor: '#ff5d6c', borderVisible: false });
    const e20 = chart.addLineSeries({ color: '#2962ff', lineWidth: 2, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false });
    const e50 = chart.addLineSeries({ color: '#818cf8', lineWidth: 2, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false });
    let rows = [], ws = null, wsTf = null, retry = 0, lines = [];

    function setMsg(t) { msg.hidden = !t; msg.textContent = t || ''; }
    // Candle countdown, like TradingView: time left in the current candle, under the price label on the right axis.
    // Binance candles are aligned to UTC (4h at 00/04/08... UTC, 1D at 00:00 UTC = 5:30 AM IST).
    const STEP = { '1m': 60, '5m': 300, '15m': 900, '1h': 3600, '4h': 14400, '1d': 86400 };
    const cd = host.querySelector('.gc-cd');
    function countdown() {
      const last = rows[rows.length - 1];
      if (!last || msg.hidden === false) { cd.hidden = true; return; }
      const step = STEP[tf], now = Date.now() / 1000;
      let left = Math.max(0, Math.ceil(step - (now % step)));
      if (left >= step) left = 0;
      const h = Math.floor(left / 3600), m = Math.floor((left % 3600) / 60), sec = left % 60, p2 = (x) => String(x).padStart(2, '0');
      cd.textContent = (h ? h + ':' + p2(m) : p2(m)) + ':' + p2(sec);
      const y = candles.priceToCoordinate(last.close);
      const w = chart.priceScale('right').width();
      if (y === null || !w || y < 0 || y > box.clientHeight - 10) { cd.hidden = true; return; }
      cd.hidden = false;
      cd.style.top = Math.round(y + 11) + 'px';
      cd.style.width = w + 'px';
      cd.style.background = last.close >= last.open ? '#2fd27f' : '#ff5d6c';
      cd.style.color = last.close >= last.open ? '#04130b' : '#fff';
      cd.title = 'Time left in this ' + tf + ' candle';
    }
    // Price-action layers (gold-smc.js): computed on the loaded candles, redrawn when a candle closes or a layer changes.
    const SMC = window.mpGoldSMC, ov = SMC ? SMC.overlay(chart, candles) : null;
    let on = {}; try { on = JSON.parse(store.get('mp-gold-layers', '') || '{}'); } catch (e) { on = {}; }
    LAYERS.forEach(([k, , d]) => { if (on[k] === undefined) on[k] = d; });
    const mtfBox = host.querySelector('[data-gc="mtf"]');
    function paintLayers() { host.querySelectorAll('[data-layer]').forEach((b) => b.classList.toggle('on', !!on[b.dataset.layer])); mtfBox.hidden = !on.mtf; }
    function smc() { if (ov && rows.length) ov.set(SMC.compute(rows.slice(0, -1).concat(rows.slice(-1)), on)); }
    // Internal structure trend on 15m, 1h, 4h and 1D, refreshed every 5 minutes.
    async function mtf() {
      if (!on.mtf || !SMC) return;
      const out = await Promise.all([['15m', '15m'], ['1h', '1H'], ['4h', '4H'], ['1d', '1D']].map(async ([iv, l]) => {
        try { const d = await (await fetch(REST + '&interval=' + iv + '&limit=300')).json(); return [l, Array.isArray(d) ? SMC.trendOf(d.map(toBar)) : 0]; } catch (e) { return [l, 0]; }
      }));
      mtfBox.innerHTML = '<span class="lbl">Structure trend</span>' + out.map(([l, t]) => `<span class="${t > 0 ? 'up' : t < 0 ? 'down' : ''}"><b>${l}</b> ${t > 0 ? '▲ Bullish' : t < 0 ? '▼ Bearish' : '— Unclear'}</span>`).join('');
    }
    host.querySelector('.gc-layers').addEventListener('click', (e) => {
      const b = e.target.closest('[data-layer]'); if (!b) return;
      on[b.dataset.layer] = !on[b.dataset.layer]; store.set('mp-gold-layers', JSON.stringify(on));
      paintLayers(); smc(); if (b.dataset.layer === 'mtf') mtf();
    });
    paintLayers(); mtf(); setInterval(() => { if (!document.hidden) mtf(); }, 5 * 60e3);
    setInterval(countdown, 1000);
    chart.timeScale().subscribeVisibleLogicalRangeChange(() => requestAnimationFrame(countdown));
    let v20 = [], v50 = [];
    // The 20 EMA is coloured by its direction: blue while rising, red while falling.
    const emaCol = (arr, i) => (i > 0 && arr[i].value < arr[i - 1].value ? '#ff5d6c' : '#2962ff');
    function redrawEma() { v20 = emaOf(rows, 20); v50 = emaOf(rows, 50); v20.forEach((pt, i) => { pt.color = emaCol(v20, i); }); e20.setData(v20); e50.setData(v50); }
    // Update only the last EMA point from the one before it, so the live lines continue the full history's values.
    function tickEma(isNew) {
      const step = (arr, n) => {
        const m = 2 / (n + 1), i = rows.length - 1, prev = arr[i - 1] ? arr[i - 1].value : rows[i].close;
        const pt = { time: rows[i].time, value: rows[i].close * m + prev * (1 - m) };
        if (isNew) arr.push(pt); else arr[i] = pt;
        return pt;
      };
      const p20 = step(v20, 20); p20.color = emaCol(v20, v20.length - 1); e20.update(p20); e50.update(step(v50, 50));
    }
    async function levels() {
      // 20-day high / low and today's typical range, from XAUUSDT daily bars (the same market as the candles).
      try {
        const d = await (await fetch(REST + '&interval=1d&limit=40')).json();
        if (!Array.isArray(d) || d.length < 22) return;
        const b = d.map(toBar), today = b[b.length - 1], prior = b.slice(-21, -1);
        const tr = b.map((x, i) => i ? Math.max(x.high, b[i - 1].close) - Math.min(x.low, b[i - 1].close) : x.high - x.low);
        const atr = tr.slice(-15, -1).reduce((a, v) => a + v, 0) / 14;
        lines.forEach((l) => candles.removePriceLine(l)); lines = [];
        const add = (price, color, title, style) => lines.push(candles.createPriceLine({ price, color, lineWidth: 1, lineStyle: style, axisLabelVisible: true, title }));
        add(Math.max(...prior.map((x) => x.high)), '#2fd27f', '20-day high', LC.LineStyle.Dashed);
        add(Math.min(...prior.map((x) => x.low)), '#ff5d6c', '20-day low', LC.LineStyle.Dashed);
        add(today.open + atr / 2, '#a3aec6', 'typical day high', LC.LineStyle.Dotted);
        add(today.open - atr / 2, '#a3aec6', 'typical day low', LC.LineStyle.Dotted);
      } catch (e) { /* levels are extras */ }
    }
    async function load() {
      setMsg('Loading…');
      host.querySelectorAll('[data-tf]').forEach((b) => b.classList.toggle('on', b.dataset.tf === tf));
      try {
        const d = await (await fetch(REST + '&interval=' + tf + '&limit=500')).json();
        if (!Array.isArray(d) || !d.length) throw new Error('no data');
        rows = d.map(toBar);
        candles.setData(rows); redrawEma(); smc();
        chart.timeScale().fitContent();
        requestAnimationFrame(countdown);
        if (rows.length > 150) chart.timeScale().setVisibleLogicalRange({ from: rows.length - 150, to: rows.length + 3 });
        setMsg('');
        document.dispatchEvent(new CustomEvent('gold:tick', { detail: { price: rows[rows.length - 1].close } }));
      } catch (e) {
        setMsg('Live gold prices could not load from Binance (your network may block it). The rest of the page still works.');
        live.textContent = 'offline'; live.className = 'gc-live off';
        return;
      }
      connect();
    }
    // Live feed: Binance first; if it sends nothing for 10 s, Bybit's XAUUSDT perpetual; if that is quiet too, poll
    // Binance's REST candles every 5 s. "● live" shows only once ticks arrive.
    let feed = 'binance', lastMsg = 0, poller = null, watchdog = null, connectAt = 0;
    const STEPS = { '1m': 60, '5m': 300, '15m': 900, '1h': 3600, '4h': 14400, '1d': 86400 };
    function setLive(t, cls) { live.textContent = t; live.className = 'gc-live' + (cls ? ' ' + cls : ''); }
    function apply(bar) {
      const last = rows[rows.length - 1];
      let isNew = false;
      if (last && bar.time === last.time) rows[rows.length - 1] = bar;
      else if (!last || bar.time > last.time) { rows.push(bar); isNew = true; }
      else return;
      candles.update(bar); countdown(); tickEma(isNew);
      if (isNew) smc();                                   // a candle closed: redraw the price-action layers
      lastMsg = Date.now();
      setLive('● live' + (feed === 'binance' ? '' : feed === 'bybit' ? ' (Bybit)' : ' (every 5 s)'), 'on');
      document.dispatchEvent(new CustomEvent('gold:tick', { detail: { price: bar.close } }));
    }
    // A trade: move the current candle's close (and high / low), or start the next candle if the trade is past it.
    function trade(price, ms) {
      const last = rows[rows.length - 1]; if (!last || !(price > 0)) return;
      const step = STEPS[tf], t = Math.floor(ms / 1000 / step) * step + IST;
      if (t < last.time) return;
      if (t === last.time) apply({ time: t, open: last.open, high: Math.max(last.high, price), low: Math.min(last.low, price), close: price, volume: last.volume });
      else apply({ time: t, open: price, high: price, low: price, close: price, volume: 0 });
    }
    function stopFeeds() {
      if (ws) { ws.onclose = null; ws.onmessage = null; try { ws.close(); } catch (e) { /* ignore */ } ws = null; }
      if (poller) { clearInterval(poller); poller = null; }
    }
    function connect() {
      if (ws && wsTf === tf && ws.readyState <= 1) return;
      stopFeeds();
      wsTf = tf; lastMsg = 0; connectAt = Date.now();
      if (feed === 'poll') { startPoll(); return; }
      try { ws = new WebSocket(feed === 'binance' ? WS(tf) : BYBIT); } catch (e) { fallback(); return; }
      setLive('connecting…');
      ws.onopen = () => {
        retry = 0;
        if (feed === 'bybit') ws.send(JSON.stringify({ op: 'subscribe', args: ['kline.' + BYBIT_TF[tf] + '.XAUUSDT', 'publicTrade.XAUUSDT'] }));
      };
      ws.onmessage = (ev) => {
        let m; try { m = JSON.parse(ev.data); } catch (e) { return; }
        if (feed === 'binance') {
          const d = m && m.data; if (!d) return;
          if (d.e === 'kline' && d.k && d.k.i === tf) { const k = d.k; apply({ time: Math.floor(k.t / 1000) + IST, open: +k.o, high: +k.h, low: +k.l, close: +k.c, volume: +k.v }); }
          else if (d.e === 'aggTrade') trade(+d.p, +d.T);
        } else {
          const topic = m && m.topic || '';
          if (topic.startsWith('kline.') && Array.isArray(m.data)) m.data.forEach((k) => apply({ time: Math.floor(+k.start / 1000) + IST, open: +k.open, high: +k.high, low: +k.low, close: +k.close, volume: +k.volume }));
          else if (topic.startsWith('publicTrade.') && Array.isArray(m.data)) m.data.forEach((x) => trade(+x.p, +x.T));
        }
      };
      ws.onclose = () => {
        setLive('reconnecting…');
        const wait = Math.min(30000, 1000 * Math.pow(2, retry++));
        setTimeout(() => { if (!document.hidden) connect(); }, wait);
      };
    }
    function fallback() { feed = feed === 'binance' ? 'bybit' : 'poll'; stopFeeds(); retry = 0; connect(); }
    function startPoll() {
      const tick = async () => {
        try { const d = await (await fetch(REST + '&interval=' + tf + '&limit=2')).json(); if (Array.isArray(d)) d.forEach((k) => apply(toBar(k))); }
        catch (e) { setLive('offline', 'off'); }
      };
      tick(); poller = setInterval(() => { if (!document.hidden) tick(); }, 5000);
    }
    // Watchdog: a feed that is open but silent for 10 s is treated as dead.
    watchdog = setInterval(() => {
      if (document.hidden || feed === 'poll' || !rows.length) return;
      if (!lastMsg && connectAt && Date.now() - connectAt > 10000) fallback();      // never sent anything
      else if (lastMsg && Date.now() - lastMsg > 15000) fallback();                  // went quiet
    }, 2000);
    host.querySelector('.gc-tfs').addEventListener('click', (e) => {
      const b = e.target.closest('[data-tf]'); if (!b || b.dataset.tf === tf) return;
      tf = b.dataset.tf; store.set('mp-gold-tf', tf); load();
    });
    document.addEventListener('visibilitychange', () => { if (!document.hidden && feed !== 'poll' && (!ws || ws.readyState > 1)) connect(); });
    load(); levels();
    setInterval(levels, 30 * 60e3);
    return { reload: load };
  }
  window.mpGoldChart = { mount };
})();
