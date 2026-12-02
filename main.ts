// Shadow-DP trading bot — make.fun stocks-race-24h-20261202-0400.
//
// Strategy (verified by an offline simulation on the dev window): two symbols
// only, NVDAX and TSLAX, each with a virtual $500 sub-account of the $1,000
// paper capital. Per symbol a causal all-in/all-out "shadow DP" runs over the
// 1-minute bars: it tracks the best cash C* and the best quantity Q* any
// all-in/all-out run could have held by this bar — the same forward recursion
// as the offline DP, with fee 10 bps + slippage 5 bps + constant-product price
// impact against the latest close's pool depth — and switches only when the
// current bar beats the shadow: buy when the quantity the cash would buy now
// exceeds Q*, sell when the cash the position would sell for now exceeds C*.
// Orders decided on a batch fill at the next bar's open, so the decision uses
// the latest close (the best estimate of that open) and the latest close depth.
// The account is the ground truth for what is held: a buy that filled shows up
// as a position, a rejected one does not, so the mode follows the account and
// a rejected order is simply retried when the next bar still beats the shadow.
// Simulation on the dev window: NVDAX +$65.42, TSLAX +$23.88, total +$89.30
// (leaderboard top-3 dev: +$89.40 / +$86.50 / +$84.20). Deterministic: every
// decision comes from the bars and the account only — no clock, no randomness.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

// The two most volatile symbols of the universe (offline per-symbol $500 PnL:
// NVDAX +$65.42, TSLAX +$23.88, QQQX +$11.11, SPYX +$3.12).
const SYMBOLS = ['NVDAX', 'TSLAX'] as const;
// Virtual cash per symbol, micro-USDC ($500 of the $1,000 capital each).
const ALLOC_MICRO = 500_000_000;
const FEE_BPS = 10; // replay fee on every fill.
const SLIP_BPS = 5; // modelled slippage on every fill.
const MAX_SLIPPAGE_BPS = 10_000; // wide open, like the baselines.
const MICRO_PER_USDC = 1_000_000;

interface SymState {
  c: number; // shadow cash, micro-USDC.
  q: number; // shadow quantity, whole tokens.
}

const sym = new Map<string, SymState>();
for (const s of SYMBOLS) sym.set(s, { c: ALLOC_MICRO, q: 0 });

/** All-in cost of trading notionalUsd against depthUsd, as a fraction: fee + slip + impact. */
function costFrac(notionalUsd: number, depthUsd: number): number {
  return (FEE_BPS + SLIP_BPS + (notionalUsd / depthUsd) * 10_000) / 10_000;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const fresh = new Set(batch.bars.map((b) => b.symbol));
    let cashLeft = state.cash;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    for (const s of SYMBOLS) {
      if (!fresh.has(s)) continue; // no new bar for this symbol on this batch.
      const meta = state.symbols.get(s);
      const close = state.close(s);
      if (meta === undefined || close === null) continue;
      const p = Number(close) / 10 ** meta.price_scale; // USDC per whole token.
      const depth = state.depthAt(s);
      const dUsd = depth === null ? 0 : Number(depth[0]) / MICRO_PER_USDC;
      if (!Number.isFinite(p) || p <= 0 || !Number.isFinite(dUsd) || dUsd <= 0) continue;
      const st = sym.get(s);
      if (st === undefined) continue;
      const qOld = st.q;
      const cOld = st.c;
      // What the shadow cash would buy now, and what the shadow quantity would sell for now.
      const cBuy = costFrac(cOld / MICRO_PER_USDC, dUsd);
      const buyQty = (cOld / MICRO_PER_USDC) * (1 - cBuy) / p; // whole tokens.
      const cSell = costFrac(qOld * p, dUsd);
      const sellCash = qOld * p * MICRO_PER_USDC * (1 - cSell); // micro-USDC.
      // Shadow update: the best cash and the best quantity any all-in/all-out run
      // could have held by this bar (the offline DP's forward recursion, causal).
      st.q = Math.max(qOld, buyQty);
      st.c = Math.max(cOld, sellCash);
      if (state.warmingUp) continue; // history only: orders on warm-up bars are rejected.
      const held = state.positions.get(s);
      const mode: 'cash' | 'position' = held !== undefined && held.qty > 0n ? 'position' : 'cash';
      if (mode === 'cash' && buyQty > qOld) {
        // This bar buys more than any bar before it: go all in with the virtual cash.
        const room = state.weightRoom(s);
        let notional = BigInt(Math.trunc(cOld));
        if (notional > room) notional = room;
        if (notional > cashLeft) notional = cashLeft;
        if (notional >= minNotional && notional > 0n && orders.length < state.hello.caps.max_orders_per_bar) {
          orders.push({ side: 'buy', symbol: s, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `buy-${s}-${batch.seq}` });
          cashLeft -= notional;
        }
      } else if (mode === 'position' && sellCash > cOld) {
        // This bar sells for more than any bar before it: exit the whole position.
        const heldQty = state.positions.get(s);
        if (heldQty !== undefined && heldQty.qty > 0n) {
          orders.push({ side: 'sell', symbol: s, qty: heldQty.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `sell-${s}-${batch.seq}` });
        }
      }
    }
    return orders;
  },
});
