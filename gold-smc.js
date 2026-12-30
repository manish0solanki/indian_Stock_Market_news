/* Price-action overlay for the gold chart (gold-smc.js): MarketPulse's own implementation of common "smart money"
   chart concepts, written from scratch (no third-party indicator code):
   - Market structure: pivots of 5 bars (internal) and 50 bars (swing). A close through the last pivot high / low is a
     BOS when it continues the trend, a CHoCH when it reverses it; CHoCH+ when the reversal already had a higher low
     (bullish) / lower high (bearish). Drawn as a line from the pivot to the break, labelled in the middle (internal
     dashed, swing solid).
   - Order blocks: on each internal break, the candle with the lowest low (bullish) / highest high (bearish) between the
     pivot and the break; its zone runs from the low to the candle's middle (bullish), or the middle to the high
     (bearish). Removed once a candle closes through it; an order block overlapping the previous one is skipped. Shows
     the last 5 of each side, each with its candle's volume and its share of the shown blocks' volume.
   - Fair value gaps: a 3-candle gap (low above the high two candles back, or the reverse), shown for 10 more candles,
     removed once a close fills it; the last 5 of each side.
   - Equal highs / lows: two 1-bar pivots within a tenth of the 200-bar average range.
   - Premium / discount: the range from the last swing high to the last swing low (each stretched to the highest high
     / lowest low since), with the top 5% (premium), middle 5% (equilibrium) and bottom 5% (discount) shaded, and
     "strong" / "weak" high and low by the swing trend.
   - Trend by timeframe: the internal structure trend on 15m, 1h, 4h and 1D.
   All on candles of { time, open, high, low, close, volume } (oldest first); positions are bar indexes, drawn with a
   Lightweight Charts series primitive. window.mpGoldSMC = { compute, overlay, trendOf }. */
(function () {
  'use strict';
  if (window.mpGoldSMC) return;
  const UP = '#089981', DN = '#f23645';
  const shade = (hex, f) => { const n = parseInt(hex.slice(1), 16); const c = (v) => Math.min(255, Math.round(v * (1 - f))); return `rgb(${c(n >> 16)},${c((n >> 8) & 255)},${c(n & 255)})`; };
  const alpha = (hex, a) => { const n = parseInt(hex.slice(1), 16); return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${a})`; };
  const vol = (v) => v >= 1e9 ? (v / 1e9).toFixed(2) + 'B' : v >= 1e6 ? (v / 1e6).toFixed(2) + 'M' : v >= 1e3 ? (v / 1e3).toFixed(1) + 'K' : String(Math.round(v));

  // Pivot at bar c with L bars each side: strictly above / below the left side, at least as high / low as the right.
  function isPivot(r, c, L, hi) {
    if (c - L < 0 || c + L >= r.length) return false;
    const v = hi ? r[c].high : r[c].low;
    for (let j = c - L; j <= c + L; j++) {
      if (j === c) continue;
      const w = hi ? r[j].high : r[j].low;
      if (j < c ? (hi ? w >= v : w <= v) : (hi ? w > v : w < v)) return false;
    }
    return true;
  }

  // Market structure with pivot length L. Returns the breaks, the final trend, and (when ob) the order blocks.
  function structure(r, L, ob) {
    let hi = null, lo = null, trend = 0;
    const highs = [], lows = [], breaks = [], blocks = [];
    const alive = { bull: [], bear: [] };
    for (let t = 1; t < r.length; t++) {
      const c = t - L;
      if (c >= L) {
        if (isPivot(r, c, L, true)) { hi = { p: r[c].high, i: c, done: false }; highs.push(hi.p); }
        if (isPivot(r, c, L, false)) { lo = { p: r[c].low, i: c, done: false }; lows.push(lo.p); }
      }
      for (const side of ['bull', 'bear']) {
        const kind = side === 'bull', pv = kind ? hi : lo;
        if (!pv || pv.done || (kind ? lows : highs).length < 2) continue;
        const crossed = kind ? (r[t].close > pv.p && r[t - 1].close <= pv.p) : (r[t].close < pv.p && r[t - 1].close >= pv.p);
        if (!crossed) continue;
        const ref = kind ? lows : highs;
        const plus = kind ? ref[ref.length - 1] > ref[ref.length - 2] : ref[ref.length - 1] < ref[ref.length - 2];
        const reversal = kind ? trend < 0 : trend > 0;
        const type = reversal ? (plus ? 'CHoCH+' : 'CHoCH') : 'BOS';
        breaks.push({ bull: kind, i0: pv.i, i1: t, p: pv.p, type });
        trend = kind ? 1 : -1; pv.done = true;
        if (ob) {
          let k = t - 1;
          for (let j = pv.i + 1; j < t; j++) if (kind ? r[j].low < r[k].low : r[j].high > r[k].high) k = j;
          const mid = (r[k].high + r[k].low) / 2;
          const blk = { bull: kind, i: k, made: t, top: kind ? mid : r[k].high, btm: kind ? r[k].low : mid, v: r[k].volume || 0, type, gone: false };
          const prev = alive[side][alive[side].length - 1];
          if (!(prev && (kind ? blk.btm < prev.top && blk.top > prev.btm : blk.top > prev.btm && blk.btm < prev.top))) { alive[side].push(blk); blocks.push(blk); }
        }
      }
      if (ob) for (const side of ['bull', 'bear']) {
        alive[side] = alive[side].filter((b) => { if (side === 'bull' ? r[t].close < b.btm : r[t].close > b.top) { b.gone = true; return false; } return true; });
      }
    }
    return { breaks, trend, blocks: blocks.filter((b) => !b.gone) };
  }
  const trendOf = (r) => structure(r, 5, false).trend;

  function compute(r, o) {
    const rects = [], segs = [], texts = [];
    if (r.length < 30) return { rects, segs, texts };
    const n = r.length;
    // market structure (internal + swing) and order blocks
    const inner = structure(r, 5, true), swing = structure(r, Math.min(50, Math.floor(n / 4)), false);
    if (o.structure) {
      const draw = (list, dash, keep) => list.slice(-keep).forEach((b) => {
        const col = b.type === 'BOS' ? (b.bull ? UP : DN) : shade(b.bull ? UP : DN, -0.45);   // CHoCH a lighter shade, readable on dark
        segs.push({ i0: b.i0, i1: b.i1, p: b.p, color: col, dash, label: b.type, above: b.bull });
      });
      draw(inner.breaks, true, 40); draw(swing.breaks, false, 20);
    }
    if (o.ob) {
      for (const side of [true, false]) {
        const shown = inner.blocks.filter((b) => b.bull === side).slice(-5);
        const total = shown.reduce((a, b) => a + b.v, 0) || 1;
        shown.forEach((b) => {
          const col = side ? UP : DN;
          rects.push({ i0: b.i, i1: n - 1, ext: true, top: b.top, btm: b.btm, fill: alpha(col, 0.12), stroke: alpha(col, 0.35),
            text: b.v ? `${vol(b.v)} (${Math.round(b.v / total * 100)}%)` : '', textColor: col, mid: true });
        });
      }
    }
    // fair value gaps
    if (o.fvg) {
      const gaps = [];
      for (let t = 2; t < n; t++) {
        if (r[t].low > r[t - 2].high) gaps.push({ bull: true, i: t - 2, made: t, top: r[t].low, btm: r[t - 2].high });
        if (r[t].high < r[t - 2].low) gaps.push({ bull: false, i: t - 2, made: t, top: r[t - 2].low, btm: r[t].high });
      }
      const open = gaps.filter((g) => { for (let j = g.made + 1; j < n; j++) if (g.bull ? r[j].close < g.btm : r[j].close > g.top) return false; return true; });
      for (const side of [true, false]) open.filter((g) => g.bull === side).slice(-5).forEach((g) => {
        rects.push({ i0: g.i, i1: Math.max(g.made + 10, n + 3), top: g.top, btm: g.btm, fill: alpha(side ? UP : DN, 0.2), stroke: null, mid: true, midColor: alpha(side ? UP : DN, 0.6) });
      });
    }
    // equal highs / lows
    if (o.eq) {
      const tr = r.map((x, i) => i ? Math.max(x.high, r[i - 1].close) - Math.min(x.low, r[i - 1].close) : x.high - x.low);
      let pt = null, pb = null; const found = [];
      for (let c = 1; c < n - 1; c++) {
        const atr = tr.slice(Math.max(0, c - 199), c + 1).reduce((a, v) => a + v, 0) / Math.min(200, c + 1);
        if (isPivot(r, c, 1, true)) { if (pt && Math.abs(r[c].high - pt.p) < atr * 0.1) found.push({ i0: pt.i, i1: c, p: r[c].high, up: false }); pt = { p: r[c].high, i: c }; }
        if (isPivot(r, c, 1, false)) { if (pb && Math.abs(r[c].low - pb.p) < atr * 0.1) found.push({ i0: pb.i, i1: c, p: r[c].low, up: true }); pb = { p: r[c].low, i: c }; }
      }
      found.slice(-20).forEach((e) => segs.push({ i0: e.i0, i1: e.i1, p: e.p, color: e.up ? UP : DN, dot: true, label: e.up ? 'EQL' : 'EQH', above: !e.up, small: true }));
    }
    // premium / discount from the last swing high and low
    if (o.pd) {
      const L = Math.min(50, Math.floor(n / 4));
      let sh = null, sl = null;
      for (let c = L; c < n - L; c++) { if (isPivot(r, c, L, true)) sh = c; if (isPivot(r, c, L, false)) sl = c; }
      if (sh !== null && sl !== null) {
        let top = r[sh].high, btm = r[sl].low;
        for (let j = sh; j < n; j++) top = Math.max(top, r[j].high);
        for (let j = sl; j < n; j++) btm = Math.min(btm, r[j].low);
        const i0 = Math.max(sh, sl), mk = (a, b) => [a * top + (1 - a) * btm, b * top + (1 - b) * btm];
        const [p1, p2] = mk(1, 0.95), [e1, e2] = mk(0.525, 0.475), [d1, d2] = mk(0.05, 0);
        rects.push({ i0, i1: n + 20, top: p1, btm: p2, fill: alpha(DN, 0.18), label: 'Premium', labelColor: DN });
        rects.push({ i0, i1: n + 20, top: e1, btm: e2, fill: 'rgba(200,200,210,0.14)', label: 'Equilibrium', labelColor: '#a3aec6' });
        rects.push({ i0, i1: n + 20, top: d1, btm: d2, fill: alpha(UP, 0.18), label: 'Discount', labelColor: UP });
        const st = swing.trend;
        texts.push({ i: n + 20, p: top, text: st < 0 ? 'Strong High' : 'Weak High', color: DN, above: true });
        texts.push({ i: n + 20, p: btm, text: st > 0 ? 'Strong Low' : 'Weak Low', color: UP, above: false });
      }
    }
    return { rects, segs, texts };
  }

  // A Lightweight Charts series primitive that draws the overlay (boxes, lines, labels) by bar index and price.
  function overlay(chart, series) {
    let data = { rects: [], segs: [], texts: [] }, request = null;
    const ts = () => chart.timeScale();
    const x = (i) => ts().logicalToCoordinate(i);
    const y = (p) => series.priceToCoordinate(p);
    const renderer = {
      draw(target) {
        target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
          const W = mediaSize.width;
          ctx.save();
          ctx.font = '600 10px Inter, system-ui, sans-serif';
          for (const b of data.rects) {
            const x1 = x(b.i0), x2 = b.ext ? W : x(b.i1), y1 = y(b.top), y2 = y(b.btm);
            if (x1 === null || x2 === null || y1 === null || y2 === null) continue;
            const L = Math.max(-5, Math.min(x1, x2)), R = Math.min(W + 5, Math.max(x1, x2));
            if (R < 0 || L > W) continue;
            ctx.fillStyle = b.fill; ctx.fillRect(L, Math.min(y1, y2), R - L, Math.abs(y2 - y1) || 1);
            if (b.stroke) { ctx.strokeStyle = b.stroke; ctx.lineWidth = 1; ctx.strokeRect(L + 0.5, Math.min(y1, y2) + 0.5, R - L - 1, Math.abs(y2 - y1)); }
            if (b.mid && (b.midColor || b.stroke)) {
              const ym = (y1 + y2) / 2; ctx.strokeStyle = b.midColor || b.stroke; ctx.setLineDash([3, 3]); ctx.beginPath(); ctx.moveTo(L, ym); ctx.lineTo(R, ym); ctx.stroke(); ctx.setLineDash([]);
            }
            if (b.text && Math.abs(y2 - y1) > 9) { ctx.fillStyle = b.textColor; ctx.textAlign = 'left'; ctx.textBaseline = 'middle'; ctx.fillText(b.text, Math.max(4, L + 4), (y1 + y2) / 2); }
            if (b.label) { ctx.fillStyle = b.labelColor; ctx.textAlign = 'left'; ctx.textBaseline = 'middle'; ctx.fillText(b.label, Math.min(R, W) - 74, (y1 + y2) / 2); }
          }
          for (const s of data.segs) {
            const x1 = x(s.i0), x2 = x(s.i1), yy = y(s.p);
            if (x1 === null || x2 === null || yy === null || x2 < 0 || x1 > W) continue;
            ctx.strokeStyle = s.color; ctx.lineWidth = 1; ctx.setLineDash(s.dot ? [1, 3] : s.dash ? [5, 4] : []);
            ctx.beginPath(); ctx.moveTo(x1, yy); ctx.lineTo(x2, yy); ctx.stroke(); ctx.setLineDash([]);
            if (s.label) {
              ctx.font = s.small ? '600 9px Inter, system-ui, sans-serif' : '700 10px Inter, system-ui, sans-serif';
              ctx.fillStyle = s.color; ctx.textAlign = 'center'; ctx.textBaseline = s.above ? 'bottom' : 'top';
              ctx.fillText(s.label, (x1 + x2) / 2, yy + (s.above ? -2 : 2));
              ctx.font = '600 10px Inter, system-ui, sans-serif';
            }
          }
          for (const t of data.texts) {
            const yy = y(t.p); if (yy === null) continue;
            ctx.fillStyle = t.color; ctx.textAlign = 'right'; ctx.textBaseline = t.above ? 'bottom' : 'top';
            ctx.fillText(t.text, W - 6, yy + (t.above ? -2 : 2));
          }
          ctx.restore();
        });
      },
    };
    const view = { renderer: () => renderer, zOrder: () => 'bottom' };
    const prim = {
      attached(p) { request = p.requestUpdate; },
      detached() { request = null; },
      updateAllViews() {},
      paneViews() { return [view]; },
    };
    series.attachPrimitive(prim);
    return { set(d) { data = d; if (request) request(); } };
  }
  window.mpGoldSMC = { compute, overlay, trendOf };
})();
