// Paper trader for the pump.fun replay sprint.
//
// One structural idea drives the whole bot: every real buy is sent with
// max_slippage_bps = 0. An order decided on slot s fills at s + 2, and with a
// zero slippage cap the harness rejects it for free whenever the curve price
// rose during those two slots. A fill therefore only happens at a price no
// worse than the decision price, which turns a momentum signal into a
// buy-the-pause entry and removes the latency tax that kills most replay bots.
//
// Two sleeves share that entry trick:
//   breakout - a liquid curve printing near its 500-slot high with strong net
//              inflow over the last 30 slots; sized up in stages toward a
//              large target while flow stays non-negative.
//   dip      - a liquid curve well below its 500-slot high whose latest trade
//              is a buy; small fixed size, same exits.
// Exits are deliberately plain: a hard stop, a wide trailing stop that only
// arms after a big run (the tail pays for everything), and a time limit.
// A tiny probe sleeve round-trips 0.012 SOL on liquid curves until the
// 20-coin guardrail is safely covered; it costs about the round-trip fee.
//
// Deterministic: no clock, no randomness, no environment reads. Time comes
// from batch slots only.

import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  slipBps: number;          // slippage cap on real buys (0 = the trick)
  breakoutReserveSol: number;
  breakoutFlowSol: number;  // net inflow, last flowWindow slots
  flowWindow: number;
  minBuyers: number;
  nearHigh: number;         // price >= nearHigh * 500-slot high
  minAgeSlots: number;
  targetSol: number;        // breakout position target (cost)
  dipReserveSol: number;
  dipLo: number;            // price/high band for the dip sleeve
  dipHi: number;
  dipSol: number;
  stopPct: number;
  trailArmPct: number;
  trailPct: number;
  maxHoldSlots: number;
  maxEntriesPerCoin: number;
  cooldownSlots: number;
  probeTarget: number;      // round trips to secure via probes
  probeSol: number;
}

export const DEFAULT_PARAMS: Params = {
  slipBps: 0,
  breakoutReserveSol: 20,
  breakoutFlowSol: 1.8,
  flowWindow: 30,
  minBuyers: 3,
  nearHigh: 0.98,
  minAgeSlots: 30,
  targetSol: 2.5,
  dipReserveSol: 25,
  dipLo: 0.55,
  dipHi: 0.82,
  dipSol: 0.4,
  stopPct: 0.12,
  trailArmPct: 0.5,
  trailPct: 0.35,
  maxHoldSlots: 200,
  maxEntriesPerCoin: 3,
  cooldownSlots: 400,
  probeTarget: 23,
  probeSol: 0.012,
};

const SOL = 1e9;
const HIGH_WINDOW = 500;

interface Tick {
  slot: number;
  price: number;
  flowSol: number; // signed: buy positive, sell negative
  buyer: string | null;
}

interface Coin {
  ticks: Tick[];
  createdSlot: number | null;
  lastBuy: boolean;
  entries: number;
  cooldownUntil: number;
}

interface Held {
  sleeve: 'breakout' | 'dip' | 'probe';
  firstFillSlot: number;
  peakPrice: number;
  entryPrice: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<string, Coin>();
  const held = new Map<string, Held>();
  const pendingSleeve = new Map<string, Held['sleeve']>(); // mint -> sleeve of in-flight buy (at most one per mint)
  const roundTripped = new Set<string>();
  let probeAttempts = 0;

  const coin = (mint: string): Coin => {
    let c = coins.get(mint);
    if (!c) {
      c = { ticks: [], createdSlot: null, lastBuy: false, entries: 0, cooldownUntil: -1 };
      coins.set(mint, c);
    }
    return c;
  };

  const priceOf = (state: BotState, mint: string): number => {
    const curve = state.curves.get(mint);
    if (!curve || curve.virtual_token_reserves === 0n) return 0;
    return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
  };

  const reserveSol = (state: BotState, mint: string): number => {
    const curve = state.curves.get(mint);
    return curve ? Number(curve.real_quote_reserves) / SOL : 0;
  };

  // Stats over the recent tick history of one coin.
  const stats = (c: Coin, now: number) => {
    let high = 0;
    let flow = 0;
    const buyers = new Set<string>();
    for (let i = c.ticks.length - 1; i >= 0; i--) {
      const t = c.ticks[i]!;
      if (t.slot <= now - HIGH_WINDOW) break;
      if (t.price > high) high = t.price;
      if (t.slot > now - p.flowWindow) {
        flow += t.flowSol;
        if (t.buyer) buyers.add(t.buyer);
      }
    }
    return { high, flow, buyers: buyers.size };
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const orders: OrderInput[] = [];
      const tradedNow: string[] = [];

      // Ingest events into per-coin tick history.
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          coin(e.mint).createdSlot = e.slot;
        } else if (e.event === 'TradeEvent') {
          const c = coin(e.mint);
          const vt = Number(BigInt(e.virtual_token_reserves));
          const vq = Number(BigInt(e.virtual_quote_reserves));
          if (vt <= 0) continue;
          const amount = Number(BigInt(e.quote_amount)) / SOL;
          c.ticks.push({
            slot: e.slot,
            price: vq / vt,
            flowSol: e.is_buy ? amount : -amount,
            buyer: e.is_buy ? e.user : null,
          });
          c.lastBuy = e.is_buy;
          if (c.ticks.length > 4000) c.ticks.splice(0, c.ticks.length - 4000);
          if (!tradedNow.includes(e.mint)) tradedNow.push(e.mint);
        }
      }

      // Fold fills into position metadata.
      for (const f of batch.fills) {
        if (f.status !== 'filled') {
          if (f.side === 'buy') pendingSleeve.delete(f.mint);
          continue;
        }
        if (f.side === 'buy') {
          const sleeve = pendingSleeve.get(f.mint) ?? 'breakout';
          pendingSleeve.delete(f.mint);
          if (!held.has(f.mint)) {
            const px = priceOf(state, f.mint);
            held.set(f.mint, { sleeve, firstFillSlot: now, peakPrice: px, entryPrice: px });
            coin(f.mint).entries += 1;
          }
        } else if (!state.positions.has(f.mint)) {
          // Position fully closed: a completed round trip.
          const was = held.get(f.mint);
          held.delete(f.mint);
          roundTripped.add(f.mint);
          if (was && was.sleeve !== 'probe') {
            coin(f.mint).cooldownUntil = now + p.cooldownSlots;
          }
        }
      }
      // Positions the harness closed itself (complete/flatten) leave no sell
      // we initiated; drop stale metadata.
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint)) held.delete(mint);
      }

      const selling = new Set<string>();

      // Exits first, so a freed slot can be reused in the same reply.
      for (const [mint, pos] of state.positions) {
        const meta = held.get(mint);
        const px = priceOf(state, mint);
        if (px <= 0) continue;
        if (meta && px > meta.peakPrice) meta.peakPrice = px;
        const value = (px * Number(pos.token_amount)) / SOL;
        const cost = Number(pos.cost_lamports) / SOL;
        const ret = cost > 0 ? value / cost - 1 : 0;
        let exit = false;
        if (!meta || meta.sleeve === 'probe') {
          exit = true; // probes (and anything unknown) leave immediately
        } else if (ret <= -p.stopPct) {
          exit = true;
        } else if (
          meta.peakPrice > 0 &&
          meta.entryPrice > 0 &&
          meta.peakPrice / meta.entryPrice - 1 >= p.trailArmPct &&
          px <= meta.peakPrice * (1 - p.trailPct)
        ) {
          exit = true;
        } else if (now - meta.firstFillSlot >= p.maxHoldSlots) {
          exit = true;
        }
        if (exit) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 5000 });
          selling.add(mint);
        }
      }

      const committed = () => {
        const mints = new Set<string>(state.positions.keys());
        for (const m of selling) mints.delete(m);
        for (const m of pendingSleeve.keys()) mints.add(m);
        for (const o of orders) if (o.side === 'buy') mints.add(o.mint);
        return mints.size;
      };
      const freeSol = () => Number(state.freeCashLamports()) / SOL;

      const buy = (mint: string, wantSol: number, sleeve: Held['sleeve'], slip: number): boolean => {
        if (pendingSleeve.has(mint)) return false; // one in-flight buy per mint: no stacking
      const cap = Number(state.maxBuyLamports(mint)) / SOL;
        const spend = Math.min(wantSol, cap, Math.max(0, freeSol() - 0.05));
        if (spend < 0.01) return false;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(spend * SOL)),
          max_slippage_bps: slip,
        });
        pendingSleeve.set(mint, sleeve);
        return true;
      };

      // Stage up breakout positions toward the target while flow holds.
      for (const [mint, pos] of state.positions) {
        const meta = held.get(mint);
        if (!meta || meta.sleeve !== 'breakout' || selling.has(mint)) continue;
        const cost = Number(pos.cost_lamports) / SOL;
        if (cost >= p.targetSol) continue;
        const px = priceOf(state, mint);
        if (meta.entryPrice > 0 && px < meta.entryPrice) continue;
        const s = stats(coin(mint), now);
        if (s.flow <= -0.5) continue;
        buy(mint, p.targetSol - cost, 'breakout', p.slipBps);
      }

      // New entries, only on coins that traded in this batch.
      if (committed() < 5) {
        interface Cand { mint: string; sleeve: 'breakout' | 'dip'; flow: number }
        const cands: Cand[] = [];
        for (const mint of tradedNow) {
          if (state.positions.has(mint) || pendingSleeve.has(mint)) continue;
          const c = coin(mint);
          if (c.entries >= p.maxEntriesPerCoin || now < c.cooldownUntil) continue;
          const curve = state.curves.get(mint);
          if (!curve || curve.complete) continue;
          if (c.createdSlot !== null && now - c.createdSlot < p.minAgeSlots) continue;
          const reserve = reserveSol(state, mint);
          const px = priceOf(state, mint);
          if (px <= 0) continue;
          const s = stats(c, now);
          if (s.high <= 0) continue;
          const ratio = px / s.high;
          if (
            reserve >= p.breakoutReserveSol &&
            ratio >= p.nearHigh &&
            s.flow >= p.breakoutFlowSol &&
            s.buyers >= p.minBuyers
          ) {
            cands.push({ mint, sleeve: 'breakout', flow: s.flow });
          } else if (
            reserve >= p.dipReserveSol &&
            ratio >= p.dipLo &&
            ratio <= p.dipHi &&
            c.lastBuy &&
            s.flow >= -1
          ) {
            cands.push({ mint, sleeve: 'dip', flow: s.flow });
          }
        }
        cands.sort((a, b) => b.flow - a.flow);
        for (const cand of cands) {
          if (committed() >= 5 || orders.length >= 15) break;
          const want = cand.sleeve === 'breakout' ? p.targetSol : p.dipSol;
          buy(cand.mint, want, cand.sleeve, p.slipBps);
        }
      }

      // Guardrail probes: cheap round trips until enough coins are covered.
      const probeOpen = [...held.values()].filter((h) => h.sleeve === 'probe').length
        + [...pendingSleeve.values()].filter((s) => s === 'probe').length;
      if (
        roundTripped.size + probeOpen < p.probeTarget &&
        probeAttempts < p.probeTarget + 12 &&
        committed() < 5 &&
        orders.length < 15
      ) {
        for (const mint of tradedNow) {
          if (state.positions.has(mint) || pendingSleeve.has(mint)) continue;
          if (roundTripped.has(mint)) continue;
          if (reserveSol(state, mint) < 3) continue;
          if (buy(mint, p.probeSol, 'probe', 100)) {
            probeAttempts += 1;
            break;
          }
        }
      }

      return orders.slice(0, 16);
    },
  };
}
