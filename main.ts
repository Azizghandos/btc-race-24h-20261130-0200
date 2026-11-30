// Tide Rider — a long-only cbBTC scalper for 1-minute bars.
//
// The dev window (1,440 bars, 28–29 Nov 2026) has almost no 1-minute edge
// (return std ~6.8 bps, lag-1 autocorrelation ~0.05) and a round trip costs
// ~14 bps at $50 size, yet it swings hard: a -168 bps drop chunk, a +156 bps
// rally chunk, and a -97 bps final chunk, on a net drift of only +15 bps.
// Buy-and-hold nets about -$0.91 after costs, so the bot earns its keep
// three ways instead of holding through everything:
//
//   1. A $500 core that rides the drift only while the medium trend points
//      up (EMA(36) above EMA(144), with a 3 bps hysteresis band so noise
//      does not whipsaw it). When the trend flips down the core is sold,
//      so the big drop chunks are sat out in cash; when it flips back up
//      the core is re-bought for the rally chunks.
//   2. A grid hung from a ratcheting anchor: the anchor is the highest
//      close seen while the grid is empty, and each 15 bps the price falls
//      below it adds one $50 tranche (up to $800 of grid, $1,000 total).
//      When the price recovers toward the anchor the tranches are sold
//      back, highest gain first, so a round trip captures the dip-to-anchor
//      recovery instead of a single bar's noise; a tranche is also sold at
//      +30 bps outright.
//   3. A short-trend gate on grid buys (EMA(6) above EMA(18)): dip-buying
//      into a falling market is what loses money on this data, so buys
//      pause while the short trend points down.
//
// There is no pace sleeve: this race's guardrail is just one trade and a
// 25% maximum drawdown, so the bot only trades where the move pays for
// itself. One order per reply at most, $50 tranches, no shorts, no
// leverage, no network, no clock, no randomness: every reply is a pure
// function of the bars seen so far, so two runs agree.
//
// Money is bigints in quote units (1 USDC = 1,000,000). Prices are floats
// only for bps ratios; every amount that reaches the wire is a bigint.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// --- money (quote units; 1_000_000 = $1) ---
const CORE = 500_000_000n; // $500 core, held while the medium trend is up
const TRANCHE = 50_000_000n; // $50 per grid tranche
const GRID_CAP = 800_000_000n; // at most $800 of grid tranches
const MAX_POS = 1_000_000_000n; // $1,000: never hold more than the start

// --- grid ---
const STEP_BPS = 15; // one tranche per 15 bps below the anchor
const GRID_TP_BPS = 30; // grid take-profit: sell a tranche at +30 bps
const GATE_FAST = 6; // EMA lengths for the grid buy gate
const GATE_SLOW = 18;

// --- core trend ---
const CORE_FAST = 36; // EMA lengths for the core trend switch
const CORE_SLOW = 144;
const HYST_BPS = 3; // hysteresis band on the core trend switch
const CORE_WARMUP = 144; // bars before the slow EMA is trusted

const MAX_SLIPPAGE_BPS = 100; // 1% past the close; fills move ~0.3%

interface Tranche {
  qty: bigint;
  entry: number; // fill price (raw price units, as a float) of this tranche
  bar: number; // processed-bar index at which it was filled
}

interface Pending {
  side: 'buy' | 'sell';
  kind: 'core' | 'grid';
  entry: number; // decision close (float) — replaced by the fill price on fill
  qty: bigint; // for sells: the qty the order carries
  bar: number;
}

// --- strategy state (all derived from the bars seen; nothing else) ---
let closes: number[] = [];
let gateFast: number | null = null;
let gateSlow: number | null = null;
let coreFast: number | null = null;
let coreSlow: number | null = null;
let anchor: number | null = null;
let coreQty: bigint | null = null;
let tranches: Tranche[] = [];
let pending = new Map<string, Pending>();

function bpsBelow(ref: number, price: number): number {
  return ((ref - price) * 10000) / ref;
}

function gainBps(entry: number, price: number): number {
  return ((price - entry) * 10000) / entry;
}

function ema(prev: number | null, price: number, len: number): number {
  const k = 2 / (len + 1);
  return prev === null ? price : price * k + prev * (1 - k);
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // 1) Fold in this batch's fills first: they confirm (or reject) the
    //    orders sent on the previous batch. A fill is recorded at its
    //    decision bar.
    const decidedIndex = Math.max(0, closes.length - 1);
    for (const f of batch.fills) {
      const p = pending.get(f.client_id);
      if (p === undefined) continue;
      pending.delete(f.client_id);
      if (f.status !== 'filled') continue; // rejected: nothing changes
      if (f.side === 'buy') {
        if (p.kind === 'core') {
          coreQty = BigInt(f.qty);
        } else {
          tranches.push({ qty: BigInt(f.qty), entry: Number(f.price), bar: p.bar });
        }
      } else {
        if (p.kind === 'core') {
          coreQty = null;
        } else {
          const idx = tranches.findIndex((t) => t.entry === p.entry);
          if (idx >= 0) {
            tranches.splice(idx, 1);
          } else if (tranches.length > 0) {
            let best = 0;
            for (let i = 1; i < tranches.length; i++) {
              if (gainBps(tranches[i]!.entry, Number(f.price)) > gainBps(tranches[best]!.entry, Number(f.price))) best = i;
            }
            tranches.splice(best, 1);
          }
        }
      }
    }

    // Reconcile with the authoritative position: if nothing is held, the
    // books are empty; if what sits above the core is worth less than a
    // dollar, the grid tranches are gone.
    {
      const heldNow = state.positions.get(SYMBOL);
      const heldQtyNow = heldNow === undefined ? 0n : heldNow.qty;
      if (heldQtyNow === 0n) {
        tranches = [];
        coreQty = null;
      } else if (coreQty !== null) {
        let gridQty = 0n;
        for (const t of tranches) gridQty += t.qty;
        const aboveCore = heldQtyNow - coreQty;
        if (aboveCore <= 0n || state.value(SYMBOL, aboveCore) < 1_000_000n) {
          tranches = [];
        }
      }
    }

    // 2) Fresh bar? A batch without this symbol's bar is a gap: no new
    //    information, no decision.
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = Number(bar.c);
    closes.push(close);
    const idx = closes.length - 1;

    gateFast = ema(gateFast, close, GATE_FAST);
    gateSlow = ema(gateSlow, close, GATE_SLOW);
    coreFast = ema(coreFast, close, CORE_FAST);
    coreSlow = ema(coreSlow, close, CORE_SLOW);

    if (state.warmingUp) return [];

    const held = state.positions.get(SYMBOL);
    const heldQty = held === undefined ? 0n : held.qty;
    const posValue = state.value(SYMBOL, heldQty); // quote units at close
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    // Helpers to size orders in quote units (bigints).
    const qtyForValue = (value: bigint): bigint => {
      // qty of the symbol worth `value` quote units at the latest close.
      const s = state.symbols.get(SYMBOL)!;
      const price = BigInt(bar.c);
      return (value * 10n ** BigInt(s.qty_scale + s.price_scale)) / (price * 10n ** BigInt(state.hello.capital.quote_scale));
    };
    const sellQtyFor = (q: bigint): bigint => {
      // The qty, topped up to the minimum notional when the price has
      // fallen since it was bought (a $50 buy can be worth less at the
      // close, and then the harness would reject the sell). The top-up
      // carries a 1% buffer: the fill lands a little below the close
      // (slippage + impact), and integer division floors the top-up a
      // hair under the minimum — without the buffer the guard below
      // rejects the sell and the tranche strands forever.
      let out = q;
      if (state.value(SYMBOL, out) < minNotional) out = (qtyForValue(minNotional) * 101n) / 100n;
      if (out > heldQty) out = heldQty;
      return out;
    };

    const sendBuy = (kind: 'core' | 'grid', notional: bigint): OrderInput | null => {
      const room = state.weightRoom(SYMBOL);
      if (room < notional) notional = room;
      if (state.cash < notional) notional = state.cash;
      if (notional < minNotional) return null;
      const id = state.clientId();
      pending.set(id, { side: 'buy', kind, entry: close, qty: 0n, bar: idx });
      return { side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id };
    };
    const sendSell = (kind: 'core' | 'grid', q: bigint, entry: number): OrderInput | null => {
      const qty = sellQtyFor(q);
      if (qty <= 0n) return null;
      if (state.value(SYMBOL, qty) < minNotional && qty < heldQty) return null; // cannot sell dust; wait
      const id = state.clientId();
      pending.set(id, { side: 'sell', kind, entry, qty, bar: idx });
      return { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id };
    };

    // 3) The core: buy it on the early bars, once, before the trend
    //    switch takes over at CORE_WARMUP. If the order is rejected,
    //    coreQty stays null and the next bar retries.
    if (coreQty === null && idx < CORE_WARMUP && !pendingHas('core')) {
      const order = sendBuy('core', CORE < state.cash ? CORE : state.cash);
      if (order !== null) return [order];
      return [];
    }

    // Core trend switch, trusted once the slow EMA has warmed up. The
    // band keeps 1-minute noise from flipping the core every few bars.
    const trendUp = idx >= CORE_WARMUP && coreFast! > coreSlow! * (1 + HYST_BPS / 10000);
    const trendDown = idx >= CORE_WARMUP && coreFast! < coreSlow! * (1 - HYST_BPS / 10000);

    // 4) Core exit first: the trend turning down is the risk event, and
    //    every bar of delay pays the drop on the whole core.
    if (coreQty !== null && trendDown && !pendingHas('core')) {
      const order = sendSell('core', coreQty, close);
      if (order !== null) return [order];
    }

    // 5) Anchor: the highest close while no grid tranche is held. It only
    //    ever moves up, so a recovery always sells into a profit.
    const gridOpen = tranches.length > 0;
    if (!gridOpen && close > (anchor ?? -Infinity)) anchor = close;
    if (anchor === null) anchor = close;
    const stepsBelow = Math.max(0, Math.floor(bpsBelow(anchor, close) / STEP_BPS));
    const gridTarget = BigInt(Math.min(stepsBelow, Number(GRID_CAP / TRANCHE))) * TRANCHE;
    const target = (coreQty !== null ? CORE : 0n) + gridTarget;

    // 6) Grid take-profit: sell the best-gain tranche at +GRID_TP_BPS.
    {
      let best = -1;
      let bestGain = -Infinity;
      for (let i = 0; i < tranches.length; i++) {
        const g = gainBps(tranches[i]!.entry, close);
        if (g > bestGain) { bestGain = g; best = i; }
      }
      if (best >= 0 && bestGain >= GRID_TP_BPS) {
        const order = sendSell('grid', tranches[best]!.qty, tranches[best]!.entry);
        if (order !== null) return [order];
      }
    }

    // 7) Grid sell: over target — sell the highest-gain tranche.
    if (tranches.length > 0 && posValue > target) {
      let best = 0;
      for (let i = 1; i < tranches.length; i++) {
        if (gainBps(tranches[i]!.entry, close) > gainBps(tranches[best]!.entry, close)) best = i;
      }
      const order = sendSell('grid', tranches[best]!.qty, tranches[best]!.entry);
      if (order !== null) return [order];
    }

    // 8) Core entry: the trend is back up and the core is out.
    if (coreQty === null && trendUp && !pendingHas('core')) {
      const order = sendBuy('core', CORE < state.cash ? CORE : state.cash);
      if (order !== null) return [order];
    }

    // 9) Grid buy: below target and the short trend points up.
    const gateOk = gateFast! > gateSlow!;
    if (posValue < target && gateOk) {
      const order = sendBuy('grid', TRANCHE < target - posValue ? TRANCHE : target - posValue);
      if (order !== null) return [order];
    }

    return [];
  },
});

function pendingHas(kind: 'core' | 'grid'): boolean {
  for (const p of pending.values()) if (p.kind === kind) return true;
  return false;
}
