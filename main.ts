// Breakout Sniper — a paper-trading bot for the Six-Hour Pump.fun Paper Trading Sprint.
//
// Idea: pump.fun memecoins live or die in their first minutes. This bot only buys a
// coin after the tape proves real buyers showed up — price breaking up over a short
// window with most of the volume on the buy side — and it gets out fast: a hard stop,
// a take-profit, a trailing stop once a runner arms it, a time stop, and a fade exit
// when buy flow dries up. Losers are cut small, runners are ridden, and most of the
// 10 SOL stays in cash between breakouts.
//
// A small probe trade keeps the entry above the guardrail floor (a round trip of at
// least 0.01 SOL on at least 20 coins): late in the run, if too few coins have been
// round-tripped, the bot buys a tiny stake in the most liquid fresh curve and flips
// it within a few hundred slots.
//
// Deterministic by construction: no clock, no environment reads, no Math.random.
// Every decision comes from the hello/batch stream and insertion-ordered maps.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------- parameters
const SOL = LAMPORTS_PER_SOL;
const STAKE_SOL = (SOL * 8n) / 100n; // 0.08 SOL total per position
const FIRST_BUY_SOL = (SOL * 3n) / 100n; // 0.03 SOL first buy
const ADD_BUY_SOL = (SOL * 25n) / 1000n; // 0.025 SOL scale-in
const MIN_BUY_SOL = (SOL * 12n) / 1000n; // 0.012 SOL smallest buy worth sending
const PROBE_SOL = (SOL * 12n) / 1000n; // 0.012 SOL guardrail probe stake
const CASH_RESERVE = SOL / 5n; // keep 0.20 SOL untouched for fees

const ENTRY_WINDOW_SLOTS = 600; // ~4 minutes of tape
const FADE_WINDOW_SLOTS = 300; // ~2 minutes for the fade exit
const MIN_AGE_SLOTS = 120; // ~48 s after creation
const MIN_REAL_SOL = (SOL * 3n) / 10n; // 0.30 SOL real reserve at entry
const MAX_REAL_SOL = SOL * 25n; // 25 SOL — past this the move is mostly done
const MIN_TRADES = 5; // trades inside the entry window
const MIN_UP_BPS = 700; // +7% over the window
const MAX_UP_BPS = 12000; // +120% — already mooned, skip
const MIN_BUY_SHARE_BPS = 5500; // >=55% of window volume is buys
const SCALE_UP_BPS = 1200; // scale in once price is +12% over entry
const TAKE_PROFIT_BPS = 15000; // sell all at 1.50x cost
const STOP_LOSS_BPS = 7200; // sell all at 0.72x cost
const TRAIL_ARM_BPS = 12500; // trailing stop arms at 1.25x cost
const TRAIL_DROP_BPS = 1800; // sell when value falls 18% under its peak
const MAX_HOLD_SLOTS = 5400; // ~36 min time stop
const FADE_NET_SOL = (SOL * 2n) / 100n; // exit when window net flow < -0.02 SOL
const PROBE_AFTER_SLOT = 12000; // start probing once the run is underway
const PROBE_HOLD_SLOTS = 300; // flip a probe after ~2 minutes at most
const PROBE_TP_BPS = 10800; // probe take-profit at 1.08x
const PROBE_SL_BPS = 9200; // probe stop at 0.92x
const BUY_SLIP_BPS = 1000; // 10% slippage on buys
const SELL_SLIP_BPS = 10000; // wide open on sells — always get out
const MAX_ORDERS_PER_BATCH = 12;

// ---------------------------------------------------------------- tape state
interface Snap {
  slot: number;
  /** Price scaled by 1e6: virtual_quote * 1_000_000 / virtual_token. */
  price: bigint;
}

interface Trade {
  slot: number;
  buy: boolean;
  sol: bigint;
}

interface Tape {
  createdSlot: number;
  lastSeenSlot: number;
  snaps: Snap[];
  trades: Trade[];
  complete: boolean;
}

interface PositionBook {
  entrySlot: number;
  entryPrice: bigint;
  peakValue: bigint;
  invested: bigint; // lamports spent on buys that filled, while the position is open
  scaledIn: boolean;
  probe: boolean;
}

const tapes = new Map<Pubkey, Tape>();
const books = new Map<Pubkey, PositionBook>();
const decided = new Set<Pubkey>(); // coins already entered (or skipped for good)
const roundTripped = new Set<Pubkey>(); // coins with a >= 0.01 SOL round trip done
const probeBought = new Set<Pubkey>();
let startSlot = -1; // absolute slot of the first batch; probes use slots since start

function priceOf(state: BotState, mint: Pubkey): bigint | null {
  const c = state.curves.get(mint);
  if (c === undefined || c.virtual_token_reserves === 0n) return null;
  return (c.virtual_quote_reserves * 1_000_000n) / c.virtual_token_reserves;
}

/** Value of a holding in lamports at the latest reserves. */
function valueOf(state: BotState, mint: Pubkey, tokens: bigint): bigint {
  const c = state.curves.get(mint);
  if (c === undefined || c.virtual_token_reserves === 0n) return 0n;
  return (tokens * c.virtual_quote_reserves) / c.virtual_token_reserves;
}

function prune(tape: Tape, slot: number): void {
  const keepFrom = slot - ENTRY_WINDOW_SLOTS;
  while (tape.snaps.length > 0 && tape.snaps[0].slot < keepFrom) tape.snaps.shift();
  while (tape.trades.length > 0 && tape.trades[0].slot < keepFrom) tape.trades.shift();
  if (tape.snaps.length > 120) tape.snaps.splice(0, tape.snaps.length - 120);
  if (tape.trades.length > 400) tape.trades.splice(0, tape.trades.length - 400);
}

function windowStats(tape: Tape, slot: number, windowSlots: number): {
  upBps: bigint;
  buyShareBps: bigint;
  netSol: bigint;
  trades: number;
  priceNow: bigint;
} | null {
  const from = slot - windowSlots;
  let oldest: Snap | null = null;
  for (const s of tape.snaps) {
    if (s.slot >= from) {
      oldest = s;
      break;
    }
  }
  const latest = tape.snaps[tape.snaps.length - 1];
  if (oldest === null || latest === undefined || oldest.price === 0n) return null;
  let buySol = 0n;
  let sellSol = 0n;
  let n = 0;
  for (const t of tape.trades) {
    if (t.slot < from) continue;
    n += 1;
    if (t.buy) buySol += t.sol;
    else sellSol += t.sol;
  }
  const total = buySol + sellSol;
  return {
    upBps: ((latest.price - oldest.price) * 10_000n) / oldest.price,
    buyShareBps: total === 0n ? 0n : (buySol * 10_000n) / total,
    netSol: buySol - sellSol,
    trades: n,
    priceNow: latest.price,
  };
}

await runBot({
  onHello(_state) {
    // Nothing to precompute: the first batch brings the first curves.
  },

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const { caps } = state.hello;
    const tx = state.txFeeLamports();
    const orders: OrderInput[] = [];
    const touched: Pubkey[] = [];
    const seen = new Set<Pubkey>();
    if (startSlot < 0) startSlot = batch.slot;
    const slotsSinceStart = batch.slot - startSlot;

    // --- fold this batch's fills into the books first -------------------
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        const b = books.get(f.mint);
        if (b !== undefined) b.invested += BigInt(f.quote_lamports);
      } else {
        // Sell filled: the round trip is done if we ever put >= 0.01 SOL in.
        const b = books.get(f.mint);
        if (b !== undefined && b.invested >= MIN_BUY_SOL) roundTripped.add(f.mint);
        books.delete(f.mint);
        decided.delete(f.mint);
      }
    }

    // --- update tapes from this batch's events ---------------------------
    for (const e of batch.events) {
      if (!seen.has(e.mint)) {
        seen.add(e.mint);
        touched.push(e.mint);
      }
      if (e.event === 'CreateEvent') {
        const t: Tape = {
          createdSlot: e.slot,
          lastSeenSlot: e.slot,
          snaps: [],
          trades: [],
          complete: false,
        };
        tapes.set(e.mint, t);
      } else if (e.event === 'TradeEvent') {
        let t = tapes.get(e.mint);
        if (t === undefined) {
          t = { createdSlot: e.slot, lastSeenSlot: e.slot, snaps: [], trades: [], complete: false };
          tapes.set(e.mint, t);
        }
        t.lastSeenSlot = e.slot;
        const p = priceOf(state, e.mint);
        if (p !== null) t.snaps.push({ slot: e.slot, price: p });
        t.trades.push({ slot: e.slot, buy: e.is_buy, sol: BigInt(e.sol_amount) });
      } else {
        const t = tapes.get(e.mint);
        if (t !== undefined) t.complete = true;
        books.delete(e.mint);
        decided.delete(e.mint);
      }
    }
    for (const mint of touched) {
      const t = tapes.get(mint);
      if (t !== undefined) prune(t, batch.slot);
    }

    // --- exits for every open position -----------------------------------
    let free = state.freeCashLamports();
    let slots = caps.max_open_positions - state.committedPositionCount();
    for (const [mint, holding] of state.positions) {
      const book = books.get(mint);
      if (book === undefined) continue;
      const cost = holding.cost_lamports;
      if (cost === 0n) continue;
      const value = valueOf(state, mint, holding.token_amount);
      if (value > book.peakValue) book.peakValue = value;
      const ratioBps = (value * 10_000n) / cost;
      const heldSlots = batch.slot - book.entrySlot;
      let exit = false;
      if (ratioBps >= TAKE_PROFIT_BPS) exit = true; // take profit
      else if (ratioBps <= STOP_LOSS_BPS) exit = true; // stop loss
      else if (ratioBps >= TRAIL_ARM_BPS && value < (book.peakValue * (10_000n - TRAIL_DROP_BPS)) / 10_000n) {
        exit = true; // trailing stop
      } else if (heldSlots >= MAX_HOLD_SLOTS && ratioBps < 11_000n) {
        exit = true; // time stop on a flat position
      }
      if (!exit && !book.probe) {
        const stats = tapeStats(tapes.get(mint), batch.slot);
        if (stats !== null && stats.netSol <= -FADE_NET_SOL) exit = true; // buyers left
      }
      if (exit) {
        if (orders.length >= MAX_ORDERS_PER_BATCH) continue;
        if (free < tx) continue;
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIP_BPS,
        });
        free -= tx;
        continue;
      }
      // --- scale in once, into strength ---------------------------------
      if (!book.scaledIn && !book.probe && book.invested < STAKE_SOL) {
        const p = priceOf(state, mint);
        if (p !== null && p >= (book.entryPrice * (10_000n + SCALE_UP_BPS)) / 10_000n) {
          const cap = state.maxBuyLamports(mint);
          const want = ADD_BUY_SOL < STAKE_SOL - book.invested ? ADD_BUY_SOL : STAKE_SOL - book.invested;
          const amount = want < cap ? want : cap;
          if (amount >= MIN_BUY_SOL && orders.length < MAX_ORDERS_PER_BATCH && free >= amount + tx) {
            orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIP_BPS });
            free -= amount + tx;
            book.scaledIn = true;
          }
        }
      }
    }

    // --- entries + probes on the coins this batch touched -----------------
    for (const mint of touched) {
      if (orders.length >= MAX_ORDERS_PER_BATCH) break;
      if (slots <= 0) break;
      if (decided.has(mint) || state.positions.has(mint)) continue;
      const tape = tapes.get(mint);
      const curve = state.curves.get(mint);
      if (tape === undefined || curve === undefined || curve.complete) continue;
      if (batch.slot - tape.createdSlot < MIN_AGE_SLOTS) continue;
      if (curve.real_quote_reserves < MIN_REAL_SOL || curve.real_quote_reserves > MAX_REAL_SOL) {
        continue;
      }
      const stats = windowStats(tape, batch.slot, ENTRY_WINDOW_SLOTS);
      if (stats === null) continue;
      const isProbe =
        slotsSinceStart >= PROBE_AFTER_SLOT &&
        roundTripped.size < 20 &&
        !probeBought.has(mint) &&
        curve.real_quote_reserves >= SOL;
      if (isProbe) {
        // Guardrail probe: tiny stake in a liquid fresh curve, flipped fast.
        const cap = state.maxBuyLamports(mint);
        const amount = PROBE_SOL < cap ? PROBE_SOL : cap;
        if (amount >= MIN_BUY_SOL && free >= amount + tx + CASH_RESERVE) {
          orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIP_BPS });
          free -= amount + tx;
          slots -= 1;
          decided.add(mint);
          probeBought.add(mint);
          books.set(mint, {
            entrySlot: batch.slot,
            entryPrice: stats.priceNow,
            peakValue: 0n,
            invested: 0n,
            scaledIn: true,
            probe: true,
          });
        }
        continue;
      }
      if (stats.trades < MIN_TRADES) continue;
      if (stats.upBps < MIN_UP_BPS || stats.upBps > MAX_UP_BPS) continue;
      if (stats.buyShareBps < MIN_BUY_SHARE_BPS) continue;
      // Breakout confirmed: buy the first tranche.
      const cap = state.maxBuyLamports(mint);
      const amount = FIRST_BUY_SOL < cap ? FIRST_BUY_SOL : cap;
      if (amount < MIN_BUY_SOL) continue;
      if (free < amount + tx + CASH_RESERVE) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIP_BPS });
      free -= amount + tx;
      slots -= 1;
      decided.add(mint);
      books.set(mint, {
        entrySlot: batch.slot,
        entryPrice: stats.priceNow,
        peakValue: 0n,
        invested: 0n,
        scaledIn: false,
        probe: false,
      });
    }

    // --- probe exits: flip probes fast -----------------------------------
    for (const [mint, holding] of state.positions) {
      const book = books.get(mint);
      if (book === undefined || !book.probe) continue;
      if (orders.some((o) => o.mint === mint && o.side === 'sell')) continue;
      const cost = holding.cost_lamports;
      if (cost === 0n) continue;
      const value = valueOf(state, mint, holding.token_amount);
      const ratioBps = (value * 10_000n) / cost;
      if (
        ratioBps >= PROBE_TP_BPS ||
        ratioBps <= PROBE_SL_BPS ||
        batch.slot - book.entrySlot >= PROBE_HOLD_SLOTS
      ) {
        if (orders.length >= MAX_ORDERS_PER_BATCH || free < tx) continue;
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIP_BPS,
        });
        free -= tx;
      }
    }

    return orders;
  },
});

/** Net SOL flow over the fade window for one tape, or null without a tape. */
function tapeStats(tape: Tape | undefined, slot: number): { netSol: bigint } | null {
  if (tape === undefined) return null;
  const from = slot - FADE_WINDOW_SLOTS;
  let buySol = 0n;
  let sellSol = 0n;
  for (const t of tape.trades) {
    if (t.slot < from) continue;
    if (t.buy) buySol += t.sol;
    else sellSol += t.sol;
  }
  return { netSol: buySol - sellSol };
}
