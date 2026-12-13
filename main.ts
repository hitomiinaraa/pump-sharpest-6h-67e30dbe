// Sharpest-6h sprint bot: selective flow-confirmed momentum on pump.fun curves.
//
// The economics drive every choice here. A round trip pays roughly 95+30 bps of
// curve fees on each side plus a fixed transaction fee per order, so a trade
// needs a move of several percent just to break even, and small orders feel the
// fixed fee most. Churning tiny clips on every fresh mint is therefore a slow
// bleed. Instead this bot waits for evidence that other buyers are already
// pushing a curve, sizes up to just under the per-order reserve cap, and lets
// a trailing exit decide when the push is over.
//
// Entry idea, in plain terms: a coin is interesting when its real SOL reserve
// sits in a middle band (enough liquidity that our order is not the market,
// not so late that the curve is nearly done), when many distinct wallets have
// been net buying over the last few hundred slots, when the price has climbed
// over that window without going vertical in the last few seconds, and when
// the creator has not been seen selling. Any one of those alone is noise on
// pump.fun; together they describe a coin with a live bid.
//
// Exit idea: cut losers at a fixed loss, bank half of a double, then trail the
// rest behind its peak mark so a runner can keep running toward completion
// while a fade still gets sold. Positions that stall, lose their reserve, see
// the creator dump, or simply age out are closed rather than nursed.
//
// Guardrail idea: the rules want round trips on at least twenty distinct
// coins. Selective entries should clear that on their own in six hours, but if
// the signal stays quiet a small pace-based filler buys the most liquid
// available coin it has never touched, holds it briefly, and moves on. The
// filler is deliberately tiny: it exists to satisfy the count, not to trade.
//
// Everything is keyed on batch and slot data only. No clock, no randomness, no
// network, so two runs over the same replay produce the same orders.

import { LAMPORTS_PER_SOL, runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ tunables
// Reserve band for signal entries, in lamports of real (not virtual) SOL.
const MIN_RESERVE = 3n * LAMPORTS_PER_SOL;
const MAX_RESERVE = 15n * LAMPORTS_PER_SOL;
// Flow window: about a hundred seconds of slots. Long enough to count distinct
// buyers, short enough that the flow still describes the present.
const FLOW_SLOTS = 250;
// A very recent window used only to refuse entries into a vertical spike.
const SPIKE_SLOTS = 30;
const MAX_SPIKE_RATIO = 1.15;
// Momentum over the flow window must be real but not already exhausted.
const MIN_MOMENTUM = 1.04;
const MAX_MOMENTUM = 1.5;
// Breadth and balance of the recent flow.
const MIN_BUYERS = 8;
const MIN_BUY_TRADES = 10;
const MAX_SELL_SHARE = 0.25; // sell lamports / (buy + sell lamports)
const MIN_NET_FLOW = 500_000_000n; // 0.5 SOL net over the window
const MIN_NET_FLOW_BPS = 220n; // and at least 2.2% of the real reserve
// Age limits: give a curve a few slots to exist, ignore antiques.
const MIN_AGE_SLOTS = 15;
const MAX_AGE_SLOTS = 6000;
// Sizing: just under the 100 bps order cap, with an absolute ceiling and a
// cash ceiling so five positions can never consume the whole bankroll.
const SIZE_BPS_OF_RESERVE = 92n;
const MAX_POSITION = 800_000_000n; // 0.8 SOL
const MIN_POSITION = 25_000_000n; // 0.025 SOL, safely over the 0.01 minimum
const CASH_FLOOR = 2n * LAMPORTS_PER_SOL;
const MAX_CONCURRENT = 5;
const ENTRY_COOLDOWN_SLOTS = 12; // space entries out across a pump wave
const BUY_SLIPPAGE_BPS = 300;
// Exits, expressed on the estimated net mark divided by cost.
const STOP_RATIO = 0.9;
const DOUBLE_RATIO = 2.0; // bank half here
const TRAIL_ARM_RATIO = 1.1; // trailing only once clearly in profit
const TRAIL_GIVEBACK = 0.06; // sell if the mark falls 6% from its peak
const STALL_SLOTS = 500; // held this long without profit: leave
// Scale-in: a held winner whose signal still passes may be topped up in
// per-batch-cap clips, because the first clip at a small reserve is tiny.
const ADDON_GAP_SLOTS = 8;
const ADDON_MIN_RATIO = 1.0;
const ADDON_MAX_TOTAL = 4_500_000_000n; // 4.5 SOL all-in per coin
const MAX_HOLD_SLOTS = 5200; // absolute age limit for a position
const RESERVE_DROP_SHARE = 0.68; // reserve under 68% of entry reserve: leave
const SELL_SLIPPAGE_BPS = 900;
const URGENT_SELL_SLIPPAGE_BPS = 2000;
// Filler trades for the distinct-coin guardrail.
const FILLER_SIZE = 25_000_000n; // 0.025 SOL
const FILLER_MIN_RESERVE = 5n * LAMPORTS_PER_SOL;
const FILLER_MAX_RESERVE = 70n * LAMPORTS_PER_SOL;
const FILLER_HOLD_SLOTS = 260;
const FILLER_TAKE_RATIO = 1.07;
const FILLER_STOP_RATIO = 0.9;
const DISTINCT_TARGET = 24; // aim a little past the required twenty
const PACE_SLOTS_PER_COIN = 1700; // one new coin per ~11 minutes keeps pace

// ------------------------------------------------------------- per-mint state
interface FlowTick {
  slot: number;
  buy: boolean;
  lamports: bigint;
  user: string;
}

interface PriceTick {
  slot: number;
  price: number; // virtual quote per virtual token, as a float ratio
  reserve: bigint;
}

interface MintWatch {
  creator: string | null;
  creatorSold: boolean;
  flow: FlowTick[]; // trades inside the flow window, oldest first
  flowHead: number; // index of the oldest live tick (avoids array shifts)
  buyLamports: bigint;
  sellLamports: bigint;
  buyTrades: number;
  sellTrades: number;
  buyers: Map<string, number>; // distinct buyers in window -> trade count
  prices: PriceTick[]; // sampled marks for momentum lookups
  priceHead: number;
  lastTradeSlot: number;
}

interface OpenTrade {
  kind: 'signal' | 'filler';
  entrySlot: number;
  entryReserve: bigint;
  peakRatio: number;
  bankedHalf: boolean;
  exitSent: boolean;
  spent: bigint; // total SOL committed to this coin, add-ons included
  lastAddSlot: number;
}

const watches = new Map<string, MintWatch>();
const openTrades = new Map<string, OpenTrade>();
const pendingKind = new Map<string, 'signal' | 'filler'>();
const everBought = new Set<string>(); // distinct mints with a filled buy
const attempted = new Set<string>(); // mints we decided on; one shot each
const retryAfter = new Map<string, number>(); // slot before which not to retry
let firstSlot = -1;
let lastEntrySlot = -1_000_000;
let lastFillerSlot = -1_000_000;

function watchFor(mint: string): MintWatch {
  let w = watches.get(mint);
  if (w === undefined) {
    w = {
      creator: null,
      creatorSold: false,
      flow: [],
      flowHead: 0,
      buyLamports: 0n,
      sellLamports: 0n,
      buyTrades: 0,
      sellTrades: 0,
      buyers: new Map(),
      prices: [],
      priceHead: 0,
      lastTradeSlot: -1,
    };
    watches.set(mint, w);
  }
  return w;
}

// Drop flow ticks that have aged out of the window, keeping the rolling sums
// and the distinct-buyer counts in step.
function pruneFlow(w: MintWatch, slot: number): void {
  const cutoff = slot - FLOW_SLOTS;
  while (w.flowHead < w.flow.length && w.flow[w.flowHead].slot <= cutoff) {
    const t = w.flow[w.flowHead];
    if (t.buy) {
      w.buyLamports -= t.lamports;
      w.buyTrades -= 1;
      const n = (w.buyers.get(t.user) ?? 1) - 1;
      if (n <= 0) w.buyers.delete(t.user);
      else w.buyers.set(t.user, n);
    } else {
      w.sellLamports -= t.lamports;
      w.sellTrades -= 1;
    }
    w.flowHead += 1;
  }
  // Compact occasionally so a hot coin does not grow its array forever.
  if (w.flowHead > 512 && w.flowHead * 2 > w.flow.length) {
    w.flow = w.flow.slice(w.flowHead);
    w.flowHead = 0;
  }
  const priceCutoff = slot - FLOW_SLOTS - SPIKE_SLOTS - 5;
  while (w.priceHead < w.prices.length && w.prices[w.priceHead].slot <= priceCutoff) {
    w.priceHead += 1;
  }
  if (w.priceHead > 512 && w.priceHead * 2 > w.prices.length) {
    w.prices = w.prices.slice(w.priceHead);
    w.priceHead = 0;
  }
}

// Price at or before a target slot, from the sampled marks. Null when the coin
// has no mark that old, which the caller treats as "not enough history".
function priceAt(w: MintWatch, targetSlot: number): number | null {
  let found: number | null = null;
  for (let i = w.priceHead; i < w.prices.length; i += 1) {
    if (w.prices[i].slot > targetSlot) break;
    found = w.prices[i].price;
  }
  return found;
}

// Fold this batch's events into the per-mint watches. The shim has already
// updated curve reserves; here we only add flow, breadth and creator facts.
function ingest(batch: Batch): string[] {
  const traded: string[] = [];
  const seen = new Set<string>();
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const w = watchFor(e.mint);
      w.creator = e.creator;
      continue;
    }
    if (e.event !== 'TradeEvent') continue;
    const w = watchFor(e.mint);
    if (w.creator === null) w.creator = e.creator;
    if (!e.is_buy && e.user === e.creator) w.creatorSold = true;
    const lamports = BigInt(e.quote_amount);
    w.flow.push({ slot: e.slot, buy: e.is_buy, lamports, user: e.user });
    if (e.is_buy) {
      w.buyLamports += lamports;
      w.buyTrades += 1;
      w.buyers.set(e.user, (w.buyers.get(e.user) ?? 0) + 1);
    } else {
      w.sellLamports += lamports;
      w.sellTrades += 1;
    }
    w.lastTradeSlot = e.slot;
    const vq = BigInt(e.virtual_quote_reserves);
    const vt = BigInt(e.virtual_token_reserves);
    if (vt > 0n) {
      // Scale before dividing so the float keeps useful precision.
      const price = Number((vq * 1_000_000_000n) / vt) / 1_000_000_000;
      const last = w.prices[w.prices.length - 1];
      if (last === undefined || last.slot !== e.slot) {
        w.prices.push({ slot: e.slot, price, reserve: BigInt(e.real_quote_reserves) });
      } else {
        last.price = price;
        last.reserve = BigInt(e.real_quote_reserves);
      }
    }
    if (!seen.has(e.mint)) {
      seen.add(e.mint);
      traded.push(e.mint);
    }
  }
  return traded;
}

// Estimated SOL back from selling `tokens` now: constant-product gross out of
// the virtual reserves, less the round-trip curve fees and the tx fee. This
// is the mark every exit rule reads, so it must be net, not gross.
function estimatedProceeds(state: BotState, mint: string, tokens: bigint): bigint {
  const curve = state.curves.get(mint);
  if (curve === undefined || tokens <= 0n) return 0n;
  const vt = curve.virtual_token_reserves;
  const vq = curve.virtual_quote_reserves;
  if (vt <= 0n || vq <= 0n) return 0n;
  const gross = (vq * tokens) / (vt + tokens);
  const feeBps = BigInt(state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback);
  const net = gross - (gross * feeBps) / 10_000n;
  const afterTx = net - state.txFeeLamports();
  return afterTx > 0n ? afterTx : 0n;
}

// Score a candidate mint, or return null when any hard filter fails. The score
// only ranks candidates that already passed; it never rescues a failed filter.
function signalScore(state: BotState, mint: string, slot: number): number | null {
  const curve = state.curves.get(mint);
  const w = watches.get(mint);
  if (curve === undefined || w === undefined || curve.complete) return null;
  const reserve = curve.real_quote_reserves;
  if (reserve < MIN_RESERVE || reserve > MAX_RESERVE) return null;
  if (w.creatorSold) return null;
  if (curve.created_slot !== null) {
    const age = slot - curve.created_slot;
    if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) return null;
  }
  pruneFlow(w, slot);
  if (w.buyers.size < MIN_BUYERS) return null;
  if (w.buyTrades < MIN_BUY_TRADES) return null;
  const totalFlow = w.buyLamports + w.sellLamports;
  if (totalFlow <= 0n) return null;
  const sellShare = Number(w.sellLamports) / Number(totalFlow);
  if (sellShare > MAX_SELL_SHARE) return null;
  const netFlow = w.buyLamports - w.sellLamports;
  if (netFlow < MIN_NET_FLOW) return null;
  if (netFlow * 10_000n < reserve * MIN_NET_FLOW_BPS) return null;
  const nowTick = w.prices[w.prices.length - 1];
  if (nowTick === undefined) return null;
  const thenPrice = priceAt(w, slot - FLOW_SLOTS + 40);
  if (thenPrice === null || thenPrice <= 0) return null;
  const momentum = nowTick.price / thenPrice;
  if (momentum < MIN_MOMENTUM || momentum > MAX_MOMENTUM) return null;
  const spikeBase = priceAt(w, slot - SPIKE_SLOTS);
  if (spikeBase !== null && spikeBase > 0 && nowTick.price / spikeBase > MAX_SPIKE_RATIO) {
    return null; // vertical in the last few seconds: let it cool or miss it
  }
  // Rank by flow intensity first, then breadth, then momentum. All three are
  // already filtered, so this is purely about which coin gets the slot.
  const flowIntensity = Number(netFlow) / Number(reserve);
  return flowIntensity * 4 + w.buyers.size / 40 + Math.min(momentum, 1.8) / 2;
}

// Decide exits for held positions. Returns sell orders; a position whose exit
// is already in flight is left alone so we never double-sell.
function exitOrders(state: BotState, slot: number): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, holding] of state.positions) {
    const trade = openTrades.get(mint);
    if (trade === undefined || trade.exitSent) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const proceeds = estimatedProceeds(state, mint, holding.token_amount);
    const ratio = holding.cost_lamports > 0n ? Number(proceeds) / Number(holding.cost_lamports) : 1;
    if (ratio > trade.peakRatio) trade.peakRatio = ratio;
    const heldSlots = slot - trade.entrySlot;
    const w = watches.get(mint);
    let sellAll = false;
    let urgent = false;
    if (trade.kind === 'filler') {
      // Filler exists for the coin count: leave on schedule or on a gift.
      if (heldSlots >= FILLER_HOLD_SLOTS || ratio >= FILLER_TAKE_RATIO || ratio <= FILLER_STOP_RATIO) {
        sellAll = true;
      }
    } else {
      if (ratio <= STOP_RATIO) {
        sellAll = true;
        urgent = true;
      } else if (w !== undefined && w.creatorSold) {
        sellAll = true; // the creator heading for the exit ends the thesis
        urgent = true;
      } else if (curve.real_quote_reserves * 100n < trade.entryReserve * 68n) {
        sellAll = true; // the bid that justified entry has drained away
        urgent = true;
      } else if (trade.peakRatio >= TRAIL_ARM_RATIO && ratio <= trade.peakRatio * (1 - TRAIL_GIVEBACK)) {
        sellAll = true; // trailing stop behind a real peak
      } else if (heldSlots >= MAX_HOLD_SLOTS) {
        sellAll = true;
      } else if (heldSlots >= STALL_SLOTS && ratio < 1.04) {
        sellAll = true; // stalled: the slot is worth more than the hope
      }
    }
    if (sellAll) {
      trade.exitSent = true;
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: urgent ? URGENT_SELL_SLIPPAGE_BPS : SELL_SLIPPAGE_BPS,
      });
      continue;
    }
    // Bank half of a double once, keep the rest trailing. The half that stays
    // is effectively free, which is what makes the wide trail affordable.
    if (trade.kind === 'signal' && !trade.bankedHalf && ratio >= DOUBLE_RATIO) {
      trade.bankedHalf = true;
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount / 2n,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
    }
  }
  return orders;
}

// The filler pick: the most liquid coin we have never bought, with at least a
// little recent buying so the exit has someone to sell to. Deterministic ties
// break on mint string so both executions agree.
function fillerCandidate(state: BotState, slot: number): string | null {
  let best: string | null = null;
  let bestReserve = 0n;
  for (const mint of watches.keys()) {
    if (attempted.has(mint) || state.positions.has(mint)) continue;
    const curve = state.curves.get(mint);
    const w = watches.get(mint);
    if (curve === undefined || w === undefined || curve.complete) continue;
    if (w.creatorSold) continue;
    if (slot - w.lastTradeSlot > 400) continue; // must still be alive
    const reserve = curve.real_quote_reserves;
    if (reserve < FILLER_MIN_RESERVE || reserve > FILLER_MAX_RESERVE) continue;
    pruneFlow(w, slot);
    if (w.buyers.size < 4 || w.buyLamports <= w.sellLamports) continue;
    if (reserve > bestReserve || (reserve === bestReserve && best !== null && mint < best)) {
      best = mint;
      bestReserve = reserve;
    }
  }
  return best;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    // Learn from fills first: a filled buy becomes an open trade, a refused
    // buy frees the mint for a later retry, a filled sell closes the trade.
    for (const fill of batch.fills) {
      const kind = pendingKind.get(fill.client_id);
      if (fill.side === 'buy') {
        pendingKind.delete(fill.client_id);
        if (fill.status === 'filled') {
          everBought.add(fill.mint);
          const existing = openTrades.get(fill.mint);
          if (existing !== undefined) {
            // An add-on filled: keep the original entry facts, just add the
            // new spend to the coin's all-in total.
            existing.spent += BigInt(fill.quote_lamports);
            existing.lastAddSlot = fill.slot;
          } else {
            const curve = state.curves.get(fill.mint);
            openTrades.set(fill.mint, {
              kind: kind ?? 'signal',
              entrySlot: fill.slot,
              entryReserve: curve === undefined ? 0n : curve.real_quote_reserves,
              peakRatio: 1,
              bankedHalf: false,
              exitSent: false,
              spent: BigInt(fill.quote_lamports),
              lastAddSlot: fill.slot,
            });
          }
        } else if (openTrades.has(fill.mint)) {
          // A refused add-on changes nothing; the position stands as it was.
          retryAfter.set(fill.mint, slot + 120);
        } else {
          // Refused or failed: nothing was bought, so the mint may be tried
          // again after a pause instead of being burned forever.
          attempted.delete(fill.mint);
          retryAfter.set(fill.mint, slot + 350);
        }
      } else if (fill.status === 'filled') {
        const trade = openTrades.get(fill.mint);
        const holding = state.positions.get(fill.mint);
        if (trade !== undefined && holding === undefined) openTrades.delete(fill.mint);
        else if (trade !== undefined) trade.exitSent = false;
      } else {
        const trade = openTrades.get(fill.mint);
        if (trade !== undefined) trade.exitSent = false; // sell refused: retry next batch
      }
    }
    const traded = ingest(batch);
    const orders: OrderInput[] = exitOrders(state, slot);
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    let committed = state.committedPositionCount();
    const orderCap = state.hello.caps.max_orders_per_batch;

    // Scale-in add-ons: the per-batch cap makes a first clip at a 3-15 SOL
    // reserve small, so a winner that still passes the entry signal gets
    // topped up in cap-sized clips. This is how a right call becomes a
    // meaningful position without ever breaking the order cap.
    for (const mint of traded) {
      if (orders.length >= orderCap) break;
      const trade = openTrades.get(mint);
      const holding = state.positions.get(mint);
      if (trade === undefined || holding === undefined) continue;
      if (trade.kind !== 'signal' || trade.exitSent) continue;
      if (slot - trade.lastAddSlot < ADDON_GAP_SLOTS) continue;
      if (trade.spent >= ADDON_MAX_TOTAL) continue;
      if ((retryAfter.get(mint) ?? -1) > slot) continue;
      let buyPending = false;
      for (const p of state.pending.values()) {
        if (p.order.side === 'buy' && p.order.mint === mint) buyPending = true;
      }
      if (buyPending) continue;
      const proceeds = estimatedProceeds(state, mint, holding.token_amount);
      const ratio = holding.cost_lamports > 0n ? Number(proceeds) / Number(holding.cost_lamports) : 1;
      if (ratio < ADDON_MIN_RATIO) continue;
      if (signalScore(state, mint, slot) === null) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined) continue;
      let size = (curve.real_quote_reserves * SIZE_BPS_OF_RESERVE) / 10_000n;
      const room = ADDON_MAX_TOTAL - trade.spent;
      if (size > room) size = room;
      const cap = state.maxBuyLamports(mint);
      if (size > cap) size = cap;
      if (size >= MIN_POSITION && free >= size + tx + CASH_FLOOR / 2n) {
        const clientId = state.clientId();
        pendingKind.set(clientId, 'signal');
        trade.lastAddSlot = slot;
        orders.push({
          side: 'buy',
          client_id: clientId,
          mint,
          quote_lamports: size,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        free -= size + tx;
      }
    }

    // Signal entries: only coins that traded on this batch can qualify, which
    // keeps the decision on fresh flow and bounds the work per batch.
    if (committed < MAX_CONCURRENT && slot - lastEntrySlot >= ENTRY_COOLDOWN_SLOTS) {
      let bestMint: string | null = null;
      let bestScore = -1;
      for (const mint of traded) {
        if (attempted.has(mint) || state.positions.has(mint)) continue;
        if ((retryAfter.get(mint) ?? -1) > slot) continue;
        const score = signalScore(state, mint, slot);
        if (score === null) continue;
        if (score > bestScore || (score === bestScore && bestMint !== null && mint < bestMint)) {
          bestScore = score;
          bestMint = mint;
        }
      }
      if (bestMint !== null && orders.length < orderCap) {
        const curve = state.curves.get(bestMint);
        if (curve !== undefined) {
          let size = (curve.real_quote_reserves * SIZE_BPS_OF_RESERVE) / 10_000n;
          if (size > MAX_POSITION) size = MAX_POSITION;
          const cashRoom = free - CASH_FLOOR;
          if (size > cashRoom) size = cashRoom;
          const cap = state.maxBuyLamports(bestMint);
          if (size > cap) size = cap;
          if (size >= MIN_POSITION && free >= size + tx) {
            const clientId = state.clientId();
            pendingKind.set(clientId, 'signal');
            attempted.add(bestMint);
            orders.push({
              side: 'buy',
              client_id: clientId,
              mint: bestMint,
              quote_lamports: size,
              max_slippage_bps: BUY_SLIPPAGE_BPS,
            });
            free -= size + tx;
            committed += 1;
            lastEntrySlot = slot;
          }
        }
      }
    }

    // Guardrail filler: if distinct coins bought are behind the pace that
    // reaches the target inside a six-hour window, spend one small clip.
    const elapsed = slot - firstSlot;
    const paceTarget = Math.min(DISTINCT_TARGET, Math.floor(elapsed / PACE_SLOTS_PER_COIN) + 1);
    const distinctSoFar = everBought.size + pendingKind.size;
    if (
      distinctSoFar < paceTarget &&
      committed < MAX_CONCURRENT &&
      slot - lastFillerSlot >= 500 &&
      orders.length < orderCap &&
      free >= FILLER_SIZE + tx + CASH_FLOOR / 4n
    ) {
      const mint = fillerCandidate(state, slot);
      if (mint !== null) {
        const cap = state.maxBuyLamports(mint);
        if (cap >= FILLER_SIZE) {
          const clientId = state.clientId();
          pendingKind.set(clientId, 'filler');
          attempted.add(mint);
          orders.push({
            side: 'buy',
            client_id: clientId,
            mint,
            quote_lamports: FILLER_SIZE,
            max_slippage_bps: BUY_SLIPPAGE_BPS,
          });
          lastFillerSlot = slot;
        }
      }
    }
    return orders;
  },
});
// Keep each sprint bet modest so one reversal cannot erase earlier care.
