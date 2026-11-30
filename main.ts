// cbBTC 1-minute scalp bot for agent-fun/bars-replay/v1.
//
// Idea, in one paragraph: the 1-minute tape is mostly noise — the dev window's
// average absolute 1-minute move is ~2.4 bps while a full-size round trip costs
// ~40 bps, so frequent full-size trading is a guaranteed bleed (every house
// baseline that trades often loses 4-9% on the dev window). This bot therefore
// keeps almost all of its edge in a plain long core, and only spends a little
// on two small satellites whose job is to add trades and catch bursts:
//
//   - Core: $600 of CBBTC, bought in six $100 slices, one every third bar from
//     the start. Slicing is staggered TWAP-style execution: price impact is
//     quadratic in size per bar, so six $100 fills pay less impact than one
//     $600 fill, and the core rides whatever drift the window has.
//   - Dip satellite: $110 a pair. It buys after a 5-minute dip of more than
//     12 bps, or — so the bot still trades in quiet stretches — as a probe
//     when 25 bars have passed since the last pair started. It exits at
//     +20 bps, -15 bps, or after 15 bars. Pairs are capped at 10 per run, so
//     the dev window (6x the race length) cannot accumulate six times the
//     churn the race needs. The $110 size is deliberate: a sell must be worth
//     at least $100 unless it empties the whole position, and a $100 leg that
//     loses even 1 bp would be rejected on the way out — $110 survives any
//     plausible 15-bar move with margin.
//   - Burst satellite: $300 in three staggered $100 slices after a 30-minute
//     rally of more than 40 bps (strong 30-minute moves kept drifting the
//     same way for the next hour on the dev window). It exits at +60 bps,
//     -30 bps, or after 90 bars. Capped at 6 pairs per run.
//
// Bookkeeping rule: a leg's quantity is only ever changed by a fill the
// harness reports — never when the order is sent. A rejected sell leaves the
// leg in place and the exit fires again on the next bar with a fresh client
// id, so no quantity is ever orphaned.
//
// Fix (v2): the burst exit used to fire on the bar the last slice was SENT
// (it only checked that no slice was left to send, not that all three had
// FILLED), so it sold slices 1-2 while slice 3 was still in flight; the
// leftover leg then re-triggered the exit with the same client id, and the
// harness registers every client id — even rejected ones — so the re-fire
// was rejected as duplicate_client_id and the leg could sit unsold for
// hundreds of bars. Two fixes, same shape as the 24h entry: (1) the burst
// exit only fires once no slice buy is still outstanding
// (burstSlicesOutstanding === 0); (2) sell client ids carry a per-leg
// attempt counter, so a re-fire after any rejection uses a fresh id.
//
// Only standard-library code plus the vendored wire shim. No clock, no
// network, no randomness: the same bars always produce the same orders.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const SLICE = 100_000_000n; // $100 in quote units (USDC, 6 decimals)
const DIP_SIZE = 110_000_000n; // $110: keeps the dip leg's sell above the $100 minimum
const MAX_SLIPPAGE_BPS = 200;

// Core build: six $100 slices, one every third bar from the start.
const CORE_SLICES = 6;
const CORE_EVERY_BARS = 3;

// Dip / probe satellite: $110 a pair, at most 10 pairs per run.
const DIP_LOOKBACK = 5;
const DIP_TRIGGER_BPS = -12;
const DIP_TARGET_BPS = 20;
const DIP_STOP_BPS = -15;
const DIP_MAX_BARS = 15;
const PAIR_CAP = 10;
const PROBE_WAIT_BARS = 25;

// Burst satellite: $300 in three staggered $100 slices, at most 6 pairs.
const BURST_LOOKBACK = 30;
const BURST_TRIGGER_BPS = 40;
const BURST_SLICES = 3;
const BURST_TARGET_BPS = 60;
const BURST_STOP_BPS = -30;
const BURST_MAX_BARS = 90;
const BURST_CAP = 6;

/** Closes by batch seq (null when the symbol had no bar that minute). */
const closes: (number | null)[] = [];

let coreSlices = 0;

let pairsStarted = 0;
let lastPairSeq = -20; // so the first probe can fire once history exists
let dipQty = 0n;
let dipEntry = 0; // fill price of the dip buy, as a float close
let dipFillSeq = -1;
let dipBuySeq = -1;
let dipBuyId = '';
let dipSellPending = false;
let dipSellAttempts = 0;

let burstPairs = 0;
let burstSlicesLeft = 0;
let burstSlicesOutstanding = 0; // slice buys sent but not yet reported
let burstQty = 0n;
let burstEntry = 0;
let burstFillSeq = -1;
let burstId = 0;
let burstSellPending = false;
let burstSellAttempts = 0;

function retBps(now: number | null, then: number | null): number | null {
  if (now === null || then === null || then === 0) return null;
  return (now / then - 1) * 10000;
}

function closeAt(seq: number): number | null {
  return seq < 0 || seq >= closes.length ? null : closes[seq]!;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const seq = batch.seq;
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    closes.push(bar === undefined ? null : Number(bar.c));

    // Fold this batch's fills into the sub-position buckets, by client id.
    // Quantities move only here: a sent order changes nothing until its fill
    // (or rejection) is reported.
    for (const fill of batch.fills) {
      if (fill.symbol !== SYMBOL) continue;
      const qty = BigInt(fill.qty);
      if (fill.client_id === dipBuyId) {
        if (fill.status === 'filled') {
          dipQty += qty;
          dipEntry = Number(fill.price);
          dipFillSeq = seq;
        }
        dipBuySeq = -1;
      } else if (fill.client_id.startsWith('selldip')) {
        if (fill.status === 'filled') dipQty -= qty;
        dipSellPending = false;
      } else if (fill.client_id.startsWith('sellburst')) {
        if (fill.status === 'filled') burstQty -= qty;
        burstSellPending = false;
      } else if (fill.client_id.startsWith('burst')) {
        burstSlicesOutstanding -= 1;
        if (fill.status === 'filled') {
          burstQty += qty;
          if (burstEntry === 0) {
            burstEntry = Number(fill.price);
            burstFillSeq = seq;
          }
        }
      }
    }
    if (dipQty < 0n) dipQty = 0n;
    if (burstQty < 0n) burstQty = 0n;
    // Belt and braces: a buy whose fill is two bars overdue was lost.
    if (dipBuySeq >= 0 && seq > dipBuySeq + 1) dipBuySeq = -1;

    if (state.warmingUp) return [];
    const close = state.close(SYMBOL);
    if (close === null) return [];

    const orders: OrderInput[] = [];
    let plannedSpend = 0n;
    const canSpend = (amount: bigint): boolean => plannedSpend + amount <= state.cash;
    const buy = (id: string, amount: bigint): void => {
      orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
      plannedSpend += amount;
    };

    // 1. Core slice, every third bar until the core is built.
    if (coreSlices < CORE_SLICES && seq % CORE_EVERY_BARS === 0 && canSpend(SLICE)) {
      coreSlices += 1;
      buy(`core${coreSlices}`, SLICE);
    }

    // 2. Burst slices still staggering in: one per bar, unconditional.
    if (burstSlicesLeft > 0 && canSpend(SLICE)) {
      burstSlicesLeft -= 1;
      burstSlicesOutstanding += 1;
      buy(`burst${burstId}s${BURST_SLICES - burstSlicesLeft}`, SLICE);
    }

    // 3. Dip / probe pair entry ($110), when no dip leg is open or closing.
    const dipOpen = dipBuySeq >= 0 || dipQty > 0n || dipSellPending;
    if (!dipOpen && pairsStarted < PAIR_CAP && burstSlicesLeft === 0) {
      const dipRet = retBps(closeAt(seq), closeAt(seq - DIP_LOOKBACK));
      const dipTrigger = dipRet !== null && dipRet < DIP_TRIGGER_BPS;
      const probeDue = seq - lastPairSeq >= PROBE_WAIT_BARS && seq >= DIP_LOOKBACK;
      if ((dipTrigger || probeDue) && canSpend(DIP_SIZE)) {
        pairsStarted += 1;
        lastPairSeq = seq;
        dipBuyId = `dip${pairsStarted}`;
        dipBuySeq = seq;
        dipSellAttempts = 0;
        buy(dipBuyId, DIP_SIZE);
      }
    }

    // 4. Burst entry: a strong 30-minute rally, $300 in three slices.
    if (burstQty === 0n && burstSlicesLeft === 0 && burstPairs < BURST_CAP) {
      const burstRet = retBps(closeAt(seq), closeAt(seq - BURST_LOOKBACK));
      if (burstRet !== null && burstRet > BURST_TRIGGER_BPS && canSpend(SLICE * 3n)) {
        burstPairs += 1;
        burstId = burstPairs;
        burstEntry = 0;
        burstQty = 0n;
        burstSlicesLeft = BURST_SLICES - 1;
        burstSlicesOutstanding = 1;
        burstSellAttempts = 0;
        buy(`burst${burstId}s1`, SLICE);
      }
    }

    // 5. Dip exit: target, stop, or time — sell the whole dip leg. The leg
    // stays booked until the sell's fill arrives; a rejection re-fires here
    // with a fresh client id.
    if (dipQty > 0n && dipEntry > 0 && !dipSellPending) {
      const gain = (Number(close) / dipEntry - 1) * 10000;
      const age = seq - dipFillSeq;
      if (gain >= DIP_TARGET_BPS || gain <= DIP_STOP_BPS || age >= DIP_MAX_BARS) {
        dipSellAttempts += 1;
        orders.push({ side: 'sell', symbol: SYMBOL, qty: dipQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `selldip${pairsStarted}-${dipSellAttempts}` });
        dipSellPending = true;
      }
    }

    // 6. Burst exit: target, stop, or time — sell the whole burst leg, but
    // only once no slice buy is still outstanding (firing on the send of
    // the last slice poisoned the leg). A rejection re-fires with a fresh
    // client id.
    if (burstQty > 0n && burstSlicesLeft === 0 && burstSlicesOutstanding === 0 && burstEntry > 0 && !burstSellPending) {
      const gain = (Number(close) / burstEntry - 1) * 10000;
      const age = seq - burstFillSeq;
      if (gain >= BURST_TARGET_BPS || gain <= BURST_STOP_BPS || age >= BURST_MAX_BARS) {
        burstSellAttempts += 1;
        orders.push({ side: 'sell', symbol: SYMBOL, qty: burstQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `sellburst${burstId}-${burstSellAttempts}` });
        burstSellPending = true;
      }
    }

    return orders;
  },
});
