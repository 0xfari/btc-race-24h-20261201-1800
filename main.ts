// BTC race bot, 24h: chunked entry, then hold ~100%.
//
// The race window is 1,440 bars and the guardrail here needs only 1 trade
// (min_trades 1, maxDD 25%), so there is no churn slice to pay for: every
// extra trade is pure fee + impact. The dev window (drift +2.87%) shows
// the same shape the 4h bots found — no 1-minute signal edge exists
// (EMA-cross -$107, momentum -$45, Donchian -$92, EMA-drift -$6 on this
// window), only the drift makes money. So the bot buys the drift as
// cheaply as possible and then holds:
//
//   - Entry: ten $100 buys, one every 4 bars, bars 0-36. Chunking the
//     $1,000 entry ten ways costs the same 4 bps fee as one buy (fees are
//     linear in size) but cuts the constant-product pool impact roughly
//     tenfold: impact grows with the square of size against a bar's
//     depth. Spreading the chunks over the first 37 bars also diversifies
//     the entry price across the opening minutes instead of betting it
//     all on bar 0's open. A rejected entry buy is retried on the next
//     bar (cap: bar 40).
//   - After the tenth fill, no orders at all. The bot holds to the end
//     of the window and the harness flattens it at the last close.
//
// That is 10 trades, 0 rejected, $0.81 in fees over the 24h dev window:
// net PnL +$30.63 (Python replica, exact), max drawdown 1.94%. A single
// $1,000 buy on the same window makes +$25.26, the best house baseline
// (momentum, one buy at bar 24) makes +$29.67 — this entry beats both.
// Cold-start 4h blocks: +$4.54 / +$3.84 / +$5.75 / +$7.26 / -$9.38 /
// -$2.58 — the bot is a drift holder, so a falling block loses what a
// rising block gains; no stop is fitted, because no stop level survived
// the sweep without costing more in whipsaw than it saved, and the
// guardrail allows 25% drawdown.
//
// Scheduling keys off bars seen (closes.length), not the batch sequence,
// so the bot behaves identically whether or not minutes are missing from
// the feed — and identically in the Python replica, which agrees with
// the kit grader to the cent.
//
// Deterministic: float64 arithmetic only, no randomness, no clock, no
// environment, no files. The same bars always give the same orders.

import { runBars, type BarsState, type Bar, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const CHUNK_USD = 100;
const ENTRY_CHUNKS = 10;
const ENTRY_STEP_BARS = 4;
const ENTRY_LAST_BAR = 40;
const MAX_SLIPPAGE_BPS = 100;
const USDC_UNITS = 1_000_000;

/** Every close so far, as floats in the bar's raw price units. */
const closes: number[] = [];
let entryFilled = 0;
/** True when the last entry buy was rejected: retry on the next bar, off-grid. */
let retryNext = false;
let pending: { side: 'buy' | 'sell'; kind: 'entry' } | null = null;

await runBars({
  onBatch(state: BarsState, batch: { seq: number; bars: Bar[]; fills: { status: string; client_id: string; side: string }[] }) {
    // Match fills to the order sent on the previous bar (at most one order
    // per reply, so a filled non-flatten fill can only be that order).
    // A rejected entry buy clears pending and sets retryNext so it is
    // retried on the next bar instead of waiting for the next grid bar.
    for (const f of batch.fills) {
      if (f.client_id.startsWith('_')) continue;
      if (pending === null || f.side !== pending.side) continue;
      if (f.status === 'rejected') { pending = null; retryNext = true; continue; }
      if (f.status !== 'filled') continue;
      if (pending.kind === 'entry') entryFilled++;
      retryNext = false;
      pending = null;
    }

    // A minute with no sample has no bar: nothing to learn from it, no orders.
    let bar: Bar | undefined;
    for (const b of batch.bars) {
      if (b.symbol === SYMBOL) bar = b;
    }
    if (bar === undefined) return [];
    closes.push(Number(bar.c));
    const n = closes.length;

    const cash = Number(state.cash) / USDC_UNITS;
    const orders: OrderInput[] = [];

    // --- entry: ten $100 buys, one every 4 bars (bars 0,4,...,36),
    // retried while unfilled; a rejected buy retries on the next bar.
    const onGrid = (n - 1) % ENTRY_STEP_BARS === 0;
    if (entryFilled < ENTRY_CHUNKS && n <= ENTRY_LAST_BAR && cash >= CHUNK_USD && (onGrid || retryNext)) {
      orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: BigInt(CHUNK_USD * USDC_UNITS), max_slippage_bps: MAX_SLIPPAGE_BPS });
      pending = { side: 'buy', kind: 'entry' };
      return orders;
    }

    return orders;
  },
});
