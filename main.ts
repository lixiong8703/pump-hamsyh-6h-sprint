// Pump.fun paper sprint bot: a selective curve rider plus scheduled guardrail probes.
//
// Two jobs, kept apart. The rider is where money is made or lost: it stakes once per coin,
// only on a bonding curve that has already proved real demand (large real SOL reserve, price
// well above its creation price, a crowd of distinct buyers pushing net SOL in over the last
// 30 slots, price still near that window's high), banks a fixed gain, cuts a fixed loss, and
// leaves at once when the coin is tainted by a creator sell or one very large sell. The probes
// exist only for the guardrail (a round trip of at least 0.01 SOL on at least 20 coins): tiny
// stakes on a timetable derived from the final's six-hour clock, spread through the first half
// of the window so a quiet final still clears the bar, never taking the last position slot
// away from the rider until late in the run.
//
// Everything is a pure function of the hello/batch/orders stream: no clock, no randomness, no
// environment or network reads, and every price comparison is bigint cross-multiplication, so
// the two graded executions produce byte-identical action logs. Paper money only; the sole
// import is the vendored SDK shim.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = LAMPORTS_PER_SOL;

// Rider entry gates.
const RIDER_STAKE = (15n * SOL) / 100n; // 0.15 SOL, once per coin
const RIDER_MIN_RESERVE = 50n * SOL; // real SOL reserve a curve must already hold
const RIDER_MIN_PRICE_X100 = 150n; // price at least 1.50x the creation price
const FLOW_WINDOW_SLOTS = 30; // recent-flow window for buyers / inflow / high
const RIDER_MIN_BUYERS = 8; // distinct buyers inside the flow window
const RIDER_MIN_INFLOW = 2n * SOL; // net SOL inflow inside the flow window
const RIDER_HIGH_KEEP_X100 = 95n; // price at least 95% of the flow-window high
const RIDER_TAKE_X100 = 125n; // bank at +25% of actual filled cost
const RIDER_CUT_X100 = 88n; // cut at -12% of actual filled cost (scan neighbourhood pick)
const RIDER_MAX_HOLD_SLOTS = 1500;
const RIDER_SLIPPAGE_BPS = 500;

// Probe schedule and exits. The final runs six hours, roughly 54,000 slots; probes fall due
// every 900 slots after a 2,000-slot warmup, so the 26th is due near offset 24,500, inside
// the first half, leaving the back half free for riders and for catching up after rejects.
const PROBE_STAKE = (12n * SOL) / 1000n; // 0.012 SOL, above the 0.01 round-trip floor
const PROBE_TARGET_FILLED = 26; // guardrail needs 20; six spare for failures and writeoffs
const PROBE_WARMUP_SLOTS = 2000;
const PROBE_EVERY_SLOTS = 900;
const PROBE_FRESH_SLOTS = 1500; // candidate must have traded within this many slots
const PROBE_TAKE_X100 = 110n;
const PROBE_CUT_X100 = 80n;
const PROBE_MAX_HOLD_SLOTS = 1800;
const PROBE_SLIPPAGE_BPS = 1000;
const PROBE_LAST_SLOT_FROM = 40000; // only past this offset may a probe take the last slot
const PROBE_MAX_IN_FLIGHT = 3;

const BIG_SELL_TAINT = 3n * SOL; // one sell this large taints a coin for good
const MAX_BUY_ATTEMPTS = 3; // per coin and kind, counting rejects and failed transactions
const SELL_SLIPPAGE_BPS = 10000; // exits always go through; the decision is already made
const CURVE_FEE_BPS = 125n; // protocol 95 + creator 30 fallback, for liquidation estimates

interface RecentTrade {
  slot: number;
  user: string;
  isBuy: boolean;
  sol: bigint;
  vq: bigint; // virtual quote reserves after the trade (price numerator)
  vt: bigint; // virtual token reserves after the trade (price denominator)
}

interface Coin {
  creator: string | null;
  createVq: bigint | null; // creation price numerator, null when no CreateEvent was seen
  createVt: bigint | null;
  tainted: boolean;
  lastTradeSlot: number;
  recent: RecentTrade[];
}

const coins = new Map<string, Coin>();
const riderAttempts = new Map<string, number>();
const probeAttempts = new Map<string, number>();
const riderDone = new Set<string>(); // filled a rider buy once: never again
const probeDone = new Set<string>(); // filled a probe buy once: one round trip is enough
const heldKind = new Map<string, 'rider' | 'probe'>();
const heldSince = new Map<string, number>();
let firstSlot = -1;
let probesFilled = 0;
let orderSeq = 0;

function coinOf(mint: string): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = { creator: null, createVq: null, createVt: null, tainted: false, lastTradeSlot: -1, recent: [] };
    coins.set(mint, c);
  }
  return c;
}

// Mark-to-spot value of `tokens` at the curve's current price, less the curve fee and one
// transaction fee. Spot marking (rather than constant-product liquidation output) banks
// rider gains earlier; the dev-set parameter scan favoured this valuation across the whole
// take/cut neighbourhood, not at a single point. Compared against actual filled cost.
function liquidationValue(vq: bigint, vt: bigint, tokens: bigint, txFee: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const gross = (vq * tokens) / vt;
  return (gross * (10000n - CURVE_FEE_BPS)) / 10000n - txFee;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const offset = slot - firstSlot;
    const caps = state.hello.caps;
    const txFee = state.txFeeLamports();
    const orders: OrderInput[] = [];

    // Fold fills first: they settle what is held, what kind it is, and the probe count.
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled') {
        const kind = f.client_id.startsWith('probe-') ? 'probe' : 'rider';
        heldKind.set(f.mint, kind);
        heldSince.set(f.mint, f.slot);
        if (kind === 'probe') {
          probesFilled += 1;
          probeDone.add(f.mint);
        } else {
          riderDone.add(f.mint);
        }
      }
      if (f.side === 'sell' && f.status === 'filled') {
        heldKind.delete(f.mint);
        heldSince.delete(f.mint);
      }
    }

    // Fold events: creation prices, creators, taint, and the recent-flow window. Collect the
    // mints that traded this batch; only they can newly qualify for a rider entry.
    const tradedNow: string[] = [];
    const seenNow = new Set<string>();
    for (const e of batch.events) {
      const c = coinOf(e.mint);
      if (e.event === 'CreateEvent') {
        c.creator = e.creator;
        c.createVq = BigInt(e.virtual_quote_reserves);
        c.createVt = BigInt(e.virtual_token_reserves);
      } else if (e.event === 'TradeEvent') {
        if (c.creator === null) c.creator = e.creator;
        const sol = BigInt(e.sol_amount);
        if (!e.is_buy && (e.user === c.creator || sol >= BIG_SELL_TAINT)) c.tainted = true;
        c.lastTradeSlot = e.slot;
        c.recent.push({
          slot: e.slot,
          user: e.user,
          isBuy: e.is_buy,
          sol,
          vq: BigInt(e.virtual_quote_reserves),
          vt: BigInt(e.virtual_token_reserves),
        });
        while (c.recent.length > 0 && c.recent[0].slot < slot - FLOW_WINDOW_SLOTS) c.recent.shift();
        if (!seenNow.has(e.mint)) {
          seenNow.add(e.mint);
          tradedNow.push(e.mint);
        }
      }
    }

    const pendingBuy = new Set<string>();
    const pendingSell = new Set<string>();
    let probesInFlight = 0;
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') {
        pendingBuy.add(p.order.mint);
        if (p.order.client_id.startsWith('probe-')) probesInFlight += 1;
      } else {
        pendingSell.add(p.order.mint);
      }
    }
    let freeCash = state.freeCashLamports();
    let committed = state.committedPositionCount();
    const room = (): boolean => orders.length < caps.max_orders_per_batch;

    // Exits before entries, so a freed slot and freed cash are visible in the same reply's
    // accounting (the harness still applies its own caps; this only keeps us inside them).
    for (const [mint, holding] of state.positions) {
      if (!room() || pendingSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const kind = heldKind.get(mint) ?? 'rider';
      const since = heldSince.get(mint) ?? slot;
      const c = coins.get(mint);
      const value = liquidationValue(curve.virtual_quote_reserves, curve.virtual_token_reserves, holding.token_amount, txFee);
      const take = kind === 'rider' ? RIDER_TAKE_X100 : PROBE_TAKE_X100;
      const cut = kind === 'rider' ? RIDER_CUT_X100 : PROBE_CUT_X100;
      const maxHold = kind === 'rider' ? RIDER_MAX_HOLD_SLOTS : PROBE_MAX_HOLD_SLOTS;
      const exit =
        (c !== undefined && c.tainted) ||
        value * 100n >= holding.cost_lamports * take ||
        value * 100n <= holding.cost_lamports * cut ||
        slot - since >= maxHold;
      if (!exit) continue;
      orderSeq += 1;
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
        client_id: `exit-${orderSeq}`,
      });
      pendingSell.add(mint);
      freeCash -= txFee;
    }

    // Rider entries on coins that traded this batch.
    for (const mint of tradedNow) {
      if (!room() || committed >= caps.max_open_positions) break;
      if (state.positions.has(mint) || pendingBuy.has(mint) || riderDone.has(mint)) continue;
      if ((riderAttempts.get(mint) ?? 0) >= MAX_BUY_ATTEMPTS) continue;
      const c = coins.get(mint);
      const curve = state.curves.get(mint);
      if (c === undefined || curve === undefined || curve.complete || c.tainted) continue;
      if (c.createVq === null || c.createVt === null) continue; // no creation baseline, no ride
      if (curve.real_quote_reserves < RIDER_MIN_RESERVE) continue;
      if (state.maxBuyLamports(mint) < RIDER_STAKE) continue;
      if (freeCash < RIDER_STAKE + txFee) continue;
      // Price versus creation price, cross-multiplied: vq/vt >= (x/100) * createVq/createVt.
      const vq = curve.virtual_quote_reserves;
      const vt = curve.virtual_token_reserves;
      if (vq * c.createVt * 100n < vt * c.createVq * RIDER_MIN_PRICE_X100) continue;
      // Recent flow: distinct buyers, net inflow, and distance from the window high.
      const buyers = new Set<string>();
      let inflow = 0n;
      let highVq = 0n;
      let highVt = 1n;
      for (const t of c.recent) {
        if (t.slot < slot - FLOW_WINDOW_SLOTS) continue;
        if (t.isBuy) {
          buyers.add(t.user);
          inflow += t.sol;
        } else {
          inflow -= t.sol;
        }
        if (t.vq * highVt > highVq * t.vt) {
          highVq = t.vq;
          highVt = t.vt;
        }
      }
      if (buyers.size < RIDER_MIN_BUYERS || inflow < RIDER_MIN_INFLOW) continue;
      if (vq * highVt * 100n < vt * highVq * RIDER_HIGH_KEEP_X100) continue;
      riderAttempts.set(mint, (riderAttempts.get(mint) ?? 0) + 1);
      orderSeq += 1;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: RIDER_STAKE,
        max_slippage_bps: RIDER_SLIPPAGE_BPS,
        client_id: `rider-${orderSeq}`,
      });
      pendingBuy.add(mint);
      freeCash -= RIDER_STAKE + txFee;
      committed += 1;
    }

    // Probes: one due per interval on the final's clock; send at most one per batch, which
    // still catches up quickly after rejects because batches arrive every traded slot.
    const probesDue =
      offset < PROBE_WARMUP_SLOTS
        ? 0
        : Math.min(PROBE_TARGET_FILLED, Math.floor((offset - PROBE_WARMUP_SLOTS) / PROBE_EVERY_SLOTS) + 1);
    const probeSlotCap = offset >= PROBE_LAST_SLOT_FROM ? caps.max_open_positions : caps.max_open_positions - 1;
    if (
      room() &&
      probesFilled + probesInFlight < probesDue &&
      probesInFlight < PROBE_MAX_IN_FLIGHT &&
      committed < probeSlotCap &&
      freeCash >= PROBE_STAKE + txFee
    ) {
      // Among eligible probe candidates pick the curve holding the most real SOL:
      // the deepest curve is the least likely to rug or reject before the round trip closes.
      let bestMint: string | null = null;
      let bestReserve = -1n;
      for (const [mint, c] of coins) {
        if (state.positions.has(mint) || pendingBuy.has(mint) || probeDone.has(mint) || riderDone.has(mint)) continue;
        if ((probeAttempts.get(mint) ?? 0) >= MAX_BUY_ATTEMPTS) continue;
        if (c.tainted || slot - c.lastTradeSlot > PROBE_FRESH_SLOTS || c.lastTradeSlot < 0) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (state.maxBuyLamports(mint) < PROBE_STAKE) continue;
        if (curve.real_quote_reserves > bestReserve) {
          bestReserve = curve.real_quote_reserves;
          bestMint = mint;
        }
      }
      if (bestMint !== null) {
        const mint = bestMint;
        probeAttempts.set(mint, (probeAttempts.get(mint) ?? 0) + 1);
        orderSeq += 1;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: PROBE_STAKE,
          max_slippage_bps: PROBE_SLIPPAGE_BPS,
          client_id: `probe-${orderSeq}`,
        });
      }
    }

    return orders;
  },
});
