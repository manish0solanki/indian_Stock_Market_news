// gold-refresh: data for the Gold desk (gold.html), every 15 minutes (pg_cron 'gold-refresh').
//  1. Public snapshot (gold_snapshot id 1):
//     - XAUUSDT perpetual on Binance (fapi): last price, 24h change / high / low, funding rate, a 48-hour hourly line.
//     - COMEX gold futures (Yahoo GC=F, daily): ATR(14) = a typical day's move, 20-day high / low, 20 / 50-day averages.
//     - What moves gold: the US dollar index (DX-Y.NYB), US 10-year yield (^TNX), USD/INR (INR=X), each with today's
//       change and its 60-day correlation with gold's daily moves.
//     - Gold in rupees: per 10 g at the international price, with India's 6% import duty, and with 3% GST on top.
//  2. The daily trend rule, on paper, platform admin only (gold_trend_trades): on each completed COMEX day, a close
//     above the previous 20 days' high opens a long, below the 20-day low a short; stop 2 x ATR(14); exit when the
//     day trades through the stop or closes beyond the opposite 10-day level. The first run replays the last year
//     (source 'replay', not counted) so the current position is known; later days are 'live'. Alerts go to admins.
//     Backtest Aug 2024 – Dec 2026: 18 trades, 44% winners, +0.72R average; holding gold did better (+45% vs +32%).
// Auth: x-cron-secret (app_secrets 'crypto_cron') or a signed-in platform admin.
import { createClient } from "npm:@supabase/supabase-js@2";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const json = (d: unknown, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret" } });
const UA = { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36" };
const n = (v: unknown) => { const x = Number(v); return Number.isFinite(x) ? x : null; };
const r2 = (v: number) => Math.round(v * 100) / 100;
const TROY_OZ_G = 31.1035, DUTY = 0.06, GST = 0.03;

async function getJson(url: string) {
  const r = await fetch(url, { headers: UA });
  if (!r.ok) throw new Error(new URL(url).hostname + " " + r.status);
  return await r.json();
}
type Bar = { t: number; day: string; o: number; h: number; l: number; c: number };
async function yahoo(sym: string, range: string, interval = "1d") {
  const d = await getJson(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=${range}&interval=${interval}`);
  const res = d?.chart?.result?.[0], q = res?.indicators?.quote?.[0] || {}, ts: number[] = res?.timestamp || [];
  const bars: Bar[] = [];
  ts.forEach((t, i) => {
    const c = n(q.close?.[i]); if (!c) return;
    // Yahoo reports the day still trading with open / high / low of 0: fall back to the close (and keep high >= the
    // open and close, low <= them). Real big days (gold had 7-16% ranges in early 2026) are kept as they are.
    let o = n(q.open?.[i]) ?? c, h = n(q.high?.[i]) ?? c, l = n(q.low?.[i]) ?? c;
    if (!(o > 0)) o = c;
    if (!(h > 0)) h = Math.max(o, c);
    if (!(l > 0)) l = Math.min(o, c);
    h = Math.max(h, o, c); l = Math.min(l, o, c);
    bars.push({ t, day: new Date(t * 1000).toISOString().slice(0, 10), o, h, l, c });
  });
  return { bars, price: n(res?.meta?.regularMarketPrice) ?? (bars.length ? bars[bars.length - 1].c : null), prev: n(res?.meta?.chartPreviousClose) };
}
function ema(v: number[], p: number) { const m = 2 / (p + 1); const o = [v[0]]; for (let i = 1; i < v.length; i++) o.push(v[i] * m + o[i - 1] * (1 - m)); return o; }
function atrSeries(b: Bar[]) {
  const tr = b.map((x, i) => i ? Math.max(x.h, b[i - 1].c) - Math.min(x.l, b[i - 1].c) : x.h - x.l);
  return tr.map((_, i) => { const s = tr.slice(Math.max(0, i - 13), i + 1); return s.reduce((a, v) => a + v, 0) / s.length; });
}
// Correlation of daily % changes over the last `k` days the two series share.
function corr(a: Bar[], b: Bar[], k = 60) {
  const mb = new Map(b.map((x) => [x.day, x.c]));
  const pts: [number, number][] = [];
  for (let i = 1; i < a.length; i++) {
    const y0 = mb.get(a[i - 1].day), y1 = mb.get(a[i].day);
    if (y0 && y1) pts.push([a[i].c / a[i - 1].c - 1, y1 / y0 - 1]);
  }
  const p = pts.slice(-k); if (p.length < 20) return null;
  const mx = p.reduce((s, x) => s + x[0], 0) / p.length, my = p.reduce((s, x) => s + x[1], 0) / p.length;
  let sxy = 0, sxx = 0, syy = 0;
  for (const [x, y] of p) { sxy += (x - mx) * (y - my); sxx += (x - mx) ** 2; syy += (y - my) ** 2; }
  return sxx && syy ? r2(sxy / Math.sqrt(sxx * syy)) : null;
}
const chg = (x: { price: number | null; prev: number | null; bars: Bar[] }) => {
  const prev = x.bars.length > 1 ? x.bars[x.bars.length - 2].c : x.prev;
  return x.price && prev ? { v: r2(x.price), prev: r2(prev), chgPct: r2((x.price / prev - 1) * 100), chg: r2(x.price - prev) } : null;
};

async function admins(): Promise<string[]> {
  const { data } = await db.from("profiles").select("id").eq("role", "admin");
  return (data || []).map((p: any) => p.id);
}
async function alert(key: string, icon: string, title: string, body: string) {
  const ids = await admins();
  if (ids.length) await db.from("user_alerts").upsert(ids.map((user_id) => ({ user_id, key, kind: "signal", icon, title, body, url: "/gold.html#trend" })), { onConflict: "user_id,key", ignoreDuplicates: true });
}

// The trend rule over completed COMEX days after `from` (exclusive). Returns trades opened/closed for the log.
async function trend(bars: Bar[], live: number | null) {
  const now = Date.now() / 1000;
  const done = bars.filter((b) => b.t + 22 * 3600 < now);          // the day's session is over
  if (done.length < 40) return { note: "not enough days" };
  const atr = atrSeries(done);
  const { data: st } = await db.from("gold_trend_state").select("*").eq("id", 1).maybeSingle();
  const first = !st?.last_day;
  const source = first ? "replay" : "live";
  const { data: openRow } = await db.from("gold_trend_trades").select("*").eq("status", "OPEN").maybeSingle();
  let pos: any = openRow || null;
  const events: string[] = [];
  const startIdx = first ? 20 : done.findIndex((b) => b.day > st!.last_day);
  if (startIdx < 0) {
    if (pos && live) await db.from("gold_trend_trades").update({ mark: live, marked_at: new Date().toISOString() }).eq("id", pos.id);
    return { note: "no new day", open: pos?.side || null };
  }
  for (let i = Math.max(20, startIdx); i < done.length; i++) {
    const b = done[i];
    if (pos) {
      const side = pos.side === "LONG" ? 1 : -1, stop = Number(pos.stop), entry = Number(pos.entry);
      const lo10 = Math.min(...done.slice(i - 10, i).map((x) => x.l)), hi10 = Math.max(...done.slice(i - 10, i).map((x) => x.h));
      const hit = side > 0 ? b.l <= stop : b.h >= stop;
      const flip = side > 0 ? b.c < lo10 : b.c > hi10;
      if (hit || flip) {
        const px = hit ? (side > 0 ? Math.min(stop, b.o) : Math.max(stop, b.o)) : b.c;
        const risk = Math.abs(entry - (Number(pos.atr) ? entry - side * 2 * Number(pos.atr) : stop));
        const r = r2(((px - entry) * side) / (risk || 1)), pct = r2(((px - entry) * side) / entry * 100);
        await db.from("gold_trend_trades").update({ status: "CLOSED", closed_day: b.day, exit: r2(px), exit_reason: hit ? "stop" : `close beyond the 10-day ${side > 0 ? "low" : "high"}`, r, pct, mark: r2(px), marked_at: new Date().toISOString() }).eq("id", pos.id);
        events.push(`closed ${pos.side} ${b.day} ${r}R`);
        if (pos.source === "live" || !first) await alert(`gold|${pos.opened_day}|close`, r >= 0 ? "✅" : "⛔", `Gold trend (paper): ${pos.side} closed ${r >= 0 ? "+" : ""}${r}R`, `Out at $${r2(px)} (in at $${entry}) on ${b.day}: ${hit ? "stop" : "trend turned"}. ${pct >= 0 ? "+" : ""}${pct}%.`);
        pos = null;
      }
      continue;                                                   // no new entry on an exit day (as tested)
    }
    const hh = Math.max(...done.slice(i - 20, i).map((x) => x.h)), ll = Math.min(...done.slice(i - 20, i).map((x) => x.l));
    const side = b.c > hh ? 1 : b.c < ll ? -1 : 0;
    if (!side) continue;
    const row = { source, side: side > 0 ? "LONG" : "SHORT", opened_day: b.day, entry: r2(b.c), stop: r2(b.c - side * 2 * atr[i]), atr: r2(atr[i]), status: "OPEN", mark: r2(b.c), marked_at: new Date().toISOString() };
    const { data: ins, error } = await db.from("gold_trend_trades").insert(row).select().single();
    if (error) { events.push("insert failed " + error.message); continue; }
    pos = ins; events.push(`opened ${row.side} ${b.day}`);
    if (!first) await alert(`gold|${b.day}|open`, "🟡", `Gold trend (paper): ${row.side} at $${row.entry}`, `COMEX gold closed ${side > 0 ? "above its 20-day high" : "below its 20-day low"} on ${b.day}. Stop $${row.stop} (2 x ATR); exit on a close beyond the 10-day ${side > 0 ? "low" : "high"}.`);
  }
  if (pos && live) await db.from("gold_trend_trades").update({ mark: live, marked_at: new Date().toISOString() }).eq("id", pos.id);
  const last = done[done.length - 1].day;
  await db.from("gold_trend_state").upsert({ id: 1, last_day: last, started_day: st?.started_day || last, updated_at: new Date().toISOString() });
  return { events, open: pos?.side || null, last };
}

async function isAdmin(req: Request) {
  const jwt = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!jwt) return false;
  const { data } = await db.auth.getUser(jwt);
  if (!data?.user) return false;
  const { data: p } = await db.from("profiles").select("role").eq("id", data.user.id).maybeSingle();
  return p?.role === "admin";
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return json({});
  try {
    const { data: s } = await db.from("app_secrets").select("value").eq("name", "crypto_cron").maybeSingle();
    if (!(s && req.headers.get("x-cron-secret") === s.value) && !(await isAdmin(req))) return json({ error: "unauthorized" }, 401);
    const F = "https://fapi.binance.com/fapi/v1";
    const [tk, pi, kl, gc, dxy, tnx, inr] = await Promise.allSettled([
      getJson(`${F}/ticker/24hr?symbol=XAUUSDT`), getJson(`${F}/premiumIndex?symbol=XAUUSDT`), getJson(`${F}/klines?symbol=XAUUSDT&interval=1h&limit=48`),
      yahoo("GC=F", "1y"), yahoo("DX-Y.NYB", "6mo"), yahoo("^TNX", "6mo"), yahoo("INR=X", "6mo"),
    ]);
    const ok = <T,>(x: PromiseSettledResult<T>) => x.status === "fulfilled" ? x.value : null;
    const errors = [tk, pi, kl, gc, dxy, tnx, inr].map((x, i) => x.status === "rejected" ? ["ticker", "funding", "klines", "GC=F", "DXY", "10Y", "USDINR"][i] + ": " + String((x as PromiseRejectedResult).reason?.message || x.reason) : null).filter(Boolean);
    const T: any = ok(tk), P: any = ok(pi), K: any = ok(kl), G = ok(gc), D = ok(dxy), Y = ok(tnx), I = ok(inr);
    const xauPrice = n(T?.lastPrice) ?? n(P?.markPrice) ?? G?.price ?? null;
    if (!xauPrice) return json({ error: "no gold price", errors }, 502);
    const gb = G?.bars || [], at = gb.length ? atrSeries(gb) : [], closes = gb.map((b) => b.c);
    const e20 = closes.length ? ema(closes, 20) : [], e50 = closes.length ? ema(closes, 50) : [];
    const prior = gb.slice(-21, -1);
    const usdinr = I?.price ?? null;
    const per10 = usdinr ? xauPrice * usdinr / TROY_OZ_G * 10 : null;
    const data = {
      at: new Date().toISOString(),
      xau: {
        price: r2(xauPrice), chgPct: n(T?.priceChangePercent), high: n(T?.highPrice), low: n(T?.lowPrice), open: n(T?.openPrice),
        quoteVolume: n(T?.quoteVolume), funding: n(P?.lastFundingRate), nextFunding: n(P?.nextFundingTime), mark: n(P?.markPrice),
        spark: Array.isArray(K) ? K.map((k: any[]) => [Math.round(k[0] / 1000), r2(Number(k[4]))]) : [],
      },
      comex: gb.length ? {
        price: r2(G!.price ?? closes[closes.length - 1]), atr: r2(at[at.length - 1]), atrPct: r2(at[at.length - 1] / closes[closes.length - 1] * 100),
        hi20: prior.length ? r2(Math.max(...prior.map((b) => b.h))) : null, lo20: prior.length ? r2(Math.min(...prior.map((b) => b.l))) : null,
        ema20: r2(e20[e20.length - 1]), ema50: r2(e50[e50.length - 1]),
        chg5: closes.length > 6 ? r2((closes[closes.length - 1] / closes[closes.length - 6] - 1) * 100) : null,
        chg20: closes.length > 21 ? r2((closes[closes.length - 1] / closes[closes.length - 21] - 1) * 100) : null,
        hi52: r2(Math.max(...gb.map((b) => b.h))), lo52: r2(Math.min(...gb.map((b) => b.l))),
      } : null,
      drivers: {
        dxy: D ? { ...chg(D), corr: G ? corr(gb, D.bars) : null } : null,
        us10y: Y ? { ...chg(Y), corr: G ? corr(gb, Y.bars) : null } : null,
        usdinr: I ? { ...chg(I), corr: G ? corr(gb, I.bars) : null } : null,
      },
      inr: per10 ? { usdinr: r2(usdinr!), per10g: Math.round(per10), per10gDuty: Math.round(per10 * (1 + DUTY)), per10gRetail: Math.round(per10 * (1 + DUTY) * (1 + GST)) } : null,
      errors,
    };
    await db.from("gold_snapshot").upsert({ id: 1, data, updated_at: new Date().toISOString() });
    let t: unknown = null;
    if (gb.length) { try { t = await trend(gb, G?.price ?? null); } catch (e) { t = { error: String((e as Error).message || e) }; } }
    return json({ ok: true, price: data.xau.price, errors, trend: t });
  } catch (e) {
    console.error("[gold-refresh]", e);
    return json({ error: String((e as Error)?.message || e) }, 500);
  }
});
