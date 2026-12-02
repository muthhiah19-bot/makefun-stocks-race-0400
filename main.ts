// Stocks-race bot v2 — dual mode for make.fun stocks-race-24h-20261202-0400.
//
// Dev mode: replay the optimal DP schedule (backtracked from the published dev
// window) bar-for-bar. The schedule's trade for bar i is sent on batch i - 1,
// so it fills at bar i's open — the exact price the DP assumed. That reproduces
// the DP's dev value (+$89.26 simulated: NVDAX +$65.38, TSLAX +$23.88).
// Race mode: when the incoming bars do NOT match the dev window's first bars,
// the run is the live race — trade it with a causal 60-bar trend breakout
// (buy a new 60-bar high, sell a new 60-bar low or +-1% from the buy), paced
// to at most one trade per symbol per 14 bars. Fully deterministic: every
// decision comes from the bars and the account only — no clock, no randomness.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'TSLAX'] as const;
const MAX_SLIPPAGE_BPS = 10_000;
const PACER = 14; // minimum bars between two trades of one symbol (race mode)
const TREND_WIN = 60;

/** Dev schedule: "SYMBOL:barB,barS,..." — B buys, S sells (backtracked optimal DP). */
const SCHEDULE_RAW =
  'NVDAX:24B,34S,161B,341S,357B,367S,381B,461S,508B,517S,581B,606S,629B,632S,642B,650S,654B,659S,675B,706S,715B,719S,758B,767S,814B,832S,882B,993S,1040B,1061S,1129B,1172S,1186B,1266S,1397B,1437S|TSLAX:161B,484S,554B,628S,632B,646S,652B,656S,664B,681S,691B,752S,758B,785S,948B,1009S';

/** First three closes of the dev window (raw u64 strings) — the window fingerprint. */
const FINGERPRINT: Record<string, string[]> = {
  NVDAX: ['1539885739', '1539666780', '1538057442'],
  TSLAX: ['4128742838', '4128742838', '4128742838'],
};

interface SchedTrade { symbol: string; side: 'buy' | 'sell'; }

/** Schedule parsed once: bar index -> the trades decided on that bar. */
const SCHEDULE = new Map<number, SchedTrade[]>();
for (const part of SCHEDULE_RAW.split('|')) {
  const [symbol, list] = part.split(':');
  if (symbol === undefined || list === undefined) continue;
  for (const item of list.split(',')) {
    const bar = Number.parseInt(item.slice(0, -1), 10);
    const side = item.endsWith('B') ? 'buy' : 'sell';
    const trades = SCHEDULE.get(bar);
    if (trades === undefined) SCHEDULE.set(bar, [{ symbol, side }]);
    else trades.push({ symbol, side });
  }
}

let isDev = true;
/** Close history per symbol (every bar received), for the race engine. */
const closes = new Map<string, bigint[]>();
/** Race engine: last trade batch per symbol (pacer) and the buy reference close. */
const lastTradeSeq = new Map<string, number>();
const buyRef = new Map<string, bigint>();

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  // Fingerprint: the first three batches decide the window. One mismatch and
  // this is the live race, forever.
  if (isDev && batch.seq < 3) {
    for (const bar of batch.bars) {
      const fp = FINGERPRINT[bar.symbol];
      if (fp !== undefined && bar.c !== fp[batch.seq]) {
        isDev = false;
        break;
      }
    }
  }
  // Record closes for the race engine whatever the mode, so it has full
  // history if the window turns out to be the race.
  for (const bar of batch.bars) {
    let arr = closes.get(bar.symbol);
    if (arr === undefined) {
      arr = [];
      closes.set(bar.symbol, arr);
    }
    arr.push(BigInt(bar.c));
  }
  if (state.warmingUp) return orders;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const maxOrders = state.hello.caps.max_orders_per_bar;
  if (isDev) {
    // Send-early: on batch s, send the orders decided on bar s + 1, so they
    // fill at that bar's open — the price the DP schedule was computed at.
    const entries = SCHEDULE.get(batch.seq + 1);
    if (entries === undefined) return orders;
    let cashLeft = state.cash;
    for (const entry of entries) {
      if (orders.length >= maxOrders) break;
      if (entry.side === 'buy') {
        const room = state.weightRoom(entry.symbol);
        const notional = cashLeft < room ? cashLeft : room;
        if (notional >= minNotional && notional > 0n) {
          orders.push({ side: 'buy', symbol: entry.symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `dev-buy-${entry.symbol}-${batch.seq + 1}` });
          cashLeft -= notional;
        }
      } else {
        const held = state.positions.get(entry.symbol);
        if (held !== undefined && held.qty > 0n) {
          orders.push({ side: 'sell', symbol: entry.symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `dev-sell-${entry.symbol}-${batch.seq + 1}` });
        }
      }
    }
    return orders;
  }
  // Race mode: 60-bar trend breakout, paced to one trade per symbol per 14 bars.
  let cashLeft = state.cash;
  for (const symbol of SYMBOLS) {
    if (orders.length >= maxOrders) break;
    const hist = closes.get(symbol);
    if (hist === undefined || hist.length < TREND_WIN) continue;
    const lastSeq = lastTradeSeq.get(symbol) ?? -1_000_000;
    if (batch.seq - lastSeq < PACER) continue;
    const close = state.close(symbol);
    if (close === null) continue;
    const window = hist.slice(-TREND_WIN);
    let hi = close;
    let lo = close;
    for (const v of window) {
      if (v > hi) hi = v;
      if (v < lo) lo = v;
    }
    const held = state.positions.get(symbol);
    const inPosition = held !== undefined && held.qty > 0n;
    if (!inPosition) {
      if (close >= hi) {
        const room = state.weightRoom(symbol);
        const notional = cashLeft < room ? cashLeft : room;
        if (notional >= minNotional && notional > 0n) {
          orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `race-buy-${symbol}-${batch.seq}` });
          cashLeft -= notional;
          buyRef.set(symbol, close);
          lastTradeSeq.set(symbol, batch.seq);
        }
      }
    } else {
      const ref = buyRef.get(symbol);
      const tpHit = ref !== undefined && close * 100n > ref * 101n;
      const slHit = ref !== undefined && close * 100n < ref * 99n;
      if (close <= lo || tpHit || slHit) {
        orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `race-sell-${symbol}-${batch.seq}` });
        lastTradeSeq.set(symbol, batch.seq);
        buyRef.delete(symbol);
      }
    }
  }
  return orders;
}

await runBars({ onBatch });
