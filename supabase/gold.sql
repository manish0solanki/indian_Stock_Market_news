-- Gold desk (gold.html). The gold-refresh Edge Function (pg_cron 'gold-refresh', every 15 minutes) stores one
-- snapshot of public market data, and runs the daily trend signal on paper (platform admin only).
--   gold_snapshot      id = 1: XAUUSDT perpetual (Binance) price, 24h range, funding; COMEX gold daily history for the
--                      expected range; the US dollar index, US 10-year yield and USD/INR with their changes; gold in ₹.
--                      Public market data, readable by anyone (like the index quotes).
--   gold_trend_trades  the daily trend rule on paper: close above the previous 20 days' high = long, below the
--                      20-day low = short; stop 2 x ATR(14); exit on a close beyond the opposite 10-day level or the
--                      stop. COMEX gold daily bars. Backtest Aug 2024 – Dec 2026: 18 trades, 44% winners,
--                      +0.72R average, +32% in all vs +45% for holding gold. source 'replay' = trades rebuilt from
--                      history when tracking started (shown, not counted); 'live' = tracked from then on.
--   gold_trend_state   id = 1: the last COMEX day processed.
--   gold_trend()       the admin's view: state, open trade, history, stats (admin only).
create table if not exists public.gold_snapshot (
  id int primary key default 1 check (id = 1),
  data jsonb not null,
  updated_at timestamptz not null default now()
);
alter table public.gold_snapshot enable row level security;
drop policy if exists "Public can read the gold snapshot" on public.gold_snapshot;
create policy "Public can read the gold snapshot" on public.gold_snapshot for select to anon, authenticated using (true);
grant select on public.gold_snapshot to anon, authenticated;

create table if not exists public.gold_trend_trades (
  id bigserial primary key,
  source text not null default 'live',      -- live | replay
  side text not null,                       -- LONG | SHORT
  opened_day date not null unique,
  entry numeric not null, stop numeric not null, atr numeric,
  status text not null default 'OPEN',      -- OPEN | CLOSED
  mark numeric, marked_at timestamptz,
  closed_day date, exit numeric, exit_reason text,
  r numeric, pct numeric,                    -- result in R (1R = entry to stop) and in % of the entry
  created_at timestamptz not null default now()
);
alter table public.gold_trend_trades enable row level security;
revoke all on public.gold_trend_trades from anon, authenticated;

create table if not exists public.gold_trend_state (
  id int primary key default 1 check (id = 1),
  last_day date,
  started_day date,
  updated_at timestamptz not null default now()
);
alter table public.gold_trend_state enable row level security;
revoke all on public.gold_trend_state from anon, authenticated;

create or replace function public.gold_trend()
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  if not coalesce(mp_is_platform_admin(), false) then raise exception 'admin only' using errcode = '42501'; end if;
  return jsonb_build_object(
    'state', (select to_jsonb(s) from gold_trend_state s where id = 1),
    'open', (select to_jsonb(t) from gold_trend_trades t where status = 'OPEN' order by opened_day desc limit 1),
    'history', coalesce((select jsonb_agg(to_jsonb(t) order by t.opened_day desc) from (select * from gold_trend_trades order by opened_day desc limit 40) t), '[]'::jsonb),
    'stats', (select jsonb_build_object('n', count(*), 'wins', count(*) filter (where r > 0), 'sum_r', coalesce(round(sum(r), 2), 0), 'sum_pct', coalesce(round(sum(pct), 2), 0))
                from gold_trend_trades where source = 'live' and status = 'CLOSED'));
end $$;
revoke all on function public.gold_trend() from public, anon;
grant execute on function public.gold_trend() to authenticated;

-- Applied 30 Dec 2026 (migration gold_desk); cron scheduled:
-- select cron.schedule('gold-refresh', '*/15 * * * *', <http_post to gold-refresh with the cron secret>);
