// Pump.fun 6H Paper Sprint bot: fast-launch crossing entry with disciplined exits.
//
// Idea, from studying the dev window's coin lifecycles: the coins that keep
// pumping are usually fast, whale-led launches - real reserves reach ~20 SOL
// within a few dozen slots of creation with almost no sell volume. Slow,
// broad, organic-looking pumps mostly fade. So this bot only enters fresh
// coins that cross a reserve threshold quickly with a tiny sell share, adds
// in cap-sized tranches while price holds near its high, and exits fast on
// a peak drawdown, a take-profit multiple, dead flow, or a time stop.
// Buy orders carry a tight slippage cap: with two slots of latency, a buy
// that only fills when the price has not run away is a free option.
//
// Deterministic: no clock, no randomness, no environment reads.

import { runBot } from './vendor/makefun-bot.ts';

// ---- parameters (tuned on the dev window, checked per quarter) ----
const REAL_LO = 20; // SOL of real reserves to qualify
const REAL_HI = 85;
const ENTRY_AGE_MAX = 280; // slots since creation
const MAX_SELL_SHARE = 0.12; // cumulative sell vol / buy vol
const MIN_AVG_BUY = 0.8; // SOL per trade, cumulative
const MAX_TOT_TRADES = 100000;
const MAX_TOT_USERS = 100000;
const ENTRY_FRAC = 0.06; // of equity
const POS_CAP = 0.375; // of equity, per position (mark value)
const MAX_POS = 4;
const ADD_GAP = 7; // slots between adds
const ADD_NEAR_HIGH = 0.06; // add only within this of peak price
const EXIT_PEAK_DD = 0.08;
const TP_MULT = 1.2; // sell all at this multiple of cost; 0 disables
const MAX_HOLD = 1400; // slots
const DEAD_NET_FRAC = 999; // net flow 280 slots < -frac * real reserves exits
const BUY_SLIP_BPS = 50;
const SELL_SLIP_BPS = 10000;
const COOLDOWN = 999999; // slots before re-entering a mint
const MIN_ORDER_SOL = 0.01;
const FEE = 0.0125;

interface MintInfo {
  created: number;
  buyVol: number;
  sellVol: number;
  trades: number;
  users: Set<string>;
  peakPrice: number;
  flowHist: { slot: number; net: number }[];
}

interface PosMeta {
  entrySlot: number;
  peakPrice: number;
  lastAdd: number;
  tpDone: boolean;
}

const info = new Map<string, MintInfo>();
const meta = new Map<string, PosMeta>();
const cooldownUntil = new Map<string, number>();
const exiting = new Set<string>();

function getInfo(mint: string, slot: number): MintInfo {
  let m = info.get(mint);
  if (!m) {
    m = { created: slot, buyVol: 0, sellVol: 0, trades: 0, users: new Set(), peakPrice: 0, flowHist: [] };
    info.set(mint, m);
  }
  return m;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    const fresh = new Set<string>();

    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const m = getInfo(e.mint, slot);
        m.created = slot;
      } else if (e.event === 'TradeEvent') {
        const m = getInfo(e.mint, slot);
        const sol = Number(BigInt(e.sol_amount)) / 1e9;
        if (e.is_buy) m.buyVol += sol; else m.sellVol += sol;
        m.trades += 1;
        m.users.add(e.user);
        m.flowHist.push({ slot, net: m.buyVol - m.sellVol });
        if (m.flowHist.length > 4000) m.flowHist.splice(0, 2000);
        fresh.add(e.mint);
      }
    }

    const priceOf = (mint: string): number => {
      const c = state.curves.get(mint);
      if (!c || c.virtual_token_reserves === 0n) return 0;
      return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
    };
    const realOf = (mint: string): number => {
      const c = state.curves.get(mint);
      return c ? Number(c.real_quote_reserves) / 1e9 : 0;
    };
    const closeValue = (mint: string, tokens: bigint): number => {
      const c = state.curves.get(mint);
      if (!c || tokens === 0n) return 0;
      const vq = Number(c.virtual_quote_reserves) / 1e9;
      const vt = Number(c.virtual_token_reserves);
      const rq = Number(c.real_quote_reserves) / 1e9;
      const t = Number(tokens);
      const q = Math.min((t * vq) / (vt + t), rq);
      return q * (1 - FEE);
    };

    let equity = Number(state.cash) / 1e9;
    for (const [mint, h] of state.positions) equity += closeValue(mint, h.token_amount);
    let avail = Number(state.freeCashLamports()) / 1e9;

    const orders: any[] = [];

    // ---- held positions: exits, then adds ----
    for (const [mint, h] of state.positions) {
      if (exiting.has(mint)) continue;
      const m = getInfo(mint, slot);
      const price = priceOf(mint);
      if (price > m.peakPrice) m.peakPrice = price;
      let pm = meta.get(mint);
      if (!pm) {
        pm = { entrySlot: slot, peakPrice: price, lastAdd: slot, tpDone: false };
        meta.set(mint, pm);
      }
      if (price > pm.peakPrice) pm.peakPrice = price;
      const val = closeValue(mint, h.token_amount);
      const cost = Number(h.cost_lamports) / 1e9;
      const age = slot - pm.entrySlot;

      const peakDdExit = pm.peakPrice > 0 && price < pm.peakPrice * (1 - EXIT_PEAK_DD);
      let net280 = 0;
      const hist = m.flowHist;
      if (hist.length > 0) {
        let base = hist[0].net;
        for (let i = hist.length - 1; i >= 0; i--) {
          if (hist[i].slot <= slot - 280) { base = hist[i].net; break; }
          base = hist[i].net;
        }
        net280 = hist[hist.length - 1].net - base;
      }
      const deadExit = net280 < -DEAD_NET_FRAC * Math.max(1, realOf(mint));
      if (peakDdExit || deadExit || age > MAX_HOLD) {
        orders.push({ side: 'sell', mint, token_amount: h.token_amount, max_slippage_bps: SELL_SLIP_BPS });
        exiting.add(mint);
        cooldownUntil.set(mint, slot + COOLDOWN);
        meta.delete(mint);
        continue;
      }
      if (TP_MULT > 0 && !pm.tpDone && cost > 0 && val > cost * TP_MULT) {
        orders.push({ side: 'sell', mint, token_amount: h.token_amount, max_slippage_bps: SELL_SLIP_BPS });
        exiting.add(mint);
        cooldownUntil.set(mint, slot + COOLDOWN);
        meta.delete(mint);
        continue;
      }
      if (slot - pm.lastAdd >= ADD_GAP && orders.length < 14) {
        const nearHigh = pm.peakPrice > 0 && price >= pm.peakPrice * (1 - ADD_NEAR_HIGH);
        const cap = equity * POS_CAP;
        if (nearHigh && val < cap) {
          const maxBuy = Number(state.maxBuyLamports(mint)) / 1e9;
          const size = Math.min(maxBuy, cap - val, avail);
          if (size >= MIN_ORDER_SOL) {
            orders.push({
              side: 'buy', mint,
              quote_lamports: BigInt(Math.floor(size * 1e9)),
              max_slippage_bps: BUY_SLIP_BPS,
            });
            avail -= size;
            pm.lastAdd = slot;
          }
        }
      }
    }
    // clear exiting flags for positions that are gone
    for (const mint of [...exiting]) {
      if (!state.positions.has(mint)) exiting.delete(mint);
    }

    // ---- entries: fresh coins crossing the reserve threshold fast ----
    const held = new Set<string>([...state.positions.keys()]);
    for (const p of state.pending.values()) if (p.order.side === 'buy') held.add(p.order.mint);
    for (const o of orders) if (o.side === 'buy') held.add(o.mint);
    let slotsOpen = MAX_POS - (held.size - exiting.size);

    if (slotsOpen > 0 && avail > MIN_ORDER_SOL) {
      const scored: { score: number; mint: string }[] = [];
      for (const mint of fresh) {
        if (held.has(mint)) continue;
        if ((cooldownUntil.get(mint) ?? 0) > slot) continue;
        const c = state.curves.get(mint);
        if (!c || c.complete) continue;
        const real = realOf(mint);
        if (real < REAL_LO || real > REAL_HI) continue;
        const m = getInfo(mint, slot);
        if (slot - m.created > ENTRY_AGE_MAX) continue;
        if (m.trades > MAX_TOT_TRADES || m.users.size > MAX_TOT_USERS) continue;
        if (m.buyVol / Math.max(1, m.trades) < MIN_AVG_BUY) continue;
        if (m.sellVol / (m.buyVol + 1e-9) > MAX_SELL_SHARE) continue;
        scored.push({ score: real, mint });
      }
      scored.sort((a, b) => b.score - a.score);
      for (const { mint } of scored.slice(0, slotsOpen)) {
        const maxBuy = Number(state.maxBuyLamports(mint)) / 1e9;
        const size = Math.min(maxBuy, equity * ENTRY_FRAC, avail);
        if (size >= MIN_ORDER_SOL) {
          orders.push({
            side: 'buy', mint,
            quote_lamports: BigInt(Math.floor(size * 1e9)),
            max_slippage_bps: BUY_SLIP_BPS,
          });
          avail -= size;
          meta.set(mint, { entrySlot: slot, peakPrice: priceOf(mint), lastAdd: slot, tpDone: false });
          slotsOpen -= 1;
        }
      }
    }

    return orders.slice(0, 16);
  },
});
