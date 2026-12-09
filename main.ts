// BTC Ledger bot: trend + dip entries sized by trend strength, trailing/hard stops,
// a portfolio drawdown brake, and a late fallback trade so the run is prize-eligible.
// See STRATEGY.md for the full reasoning. One file, no imports, erasable TypeScript.
//
// Protocol (agent-fun/btc-ledger/v1): one JSON candle per line in (ETH, SOL, RAY per
// 15-minute step, prices as pBTC integer strings), exactly one decision per line out,
// in lockstep: {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}
// with N a whole number 20..100. Lines are split on "\n" alone; a line that cannot be
// read is answered with a hold so the bot never falls out of lockstep.

// BTC Ledger strategy v2: ranked trend entries, pyramiding, layered exits, portfolio brake.
// Pure and deterministic. Mirrors ledger fills/balances with BigInt.

interface Params {
  emaFast: number;
  emaSlow: number;
  minBars: number;       // min history before trend entries
  momBars: number;
  momMin: number;
  rankBars: number;      // relative-strength lookback for ranking assets
  rankTopK: number;      // enter only if asset ranks within top K by rankBars momentum (3 = all)
  breakoutBars: number;  // 0 = off
  breakoutTol: number;
  dipMin: number;        // 0 = dip entry off
  dipMax: number;
  dipBars: number;
  sizePct: number;
  momSizeRef: number;    // momentum at which size multiplier = 1 (0 = fixed size)
  dipSizeMult: number;   // dip entries sized sizePct * this (capped 100)
  pyramidPct: number;    // add-on size when trend strengthens while holding (0 = off)
  pyramidBars: number;   // min bars between adds; add needs new pyramidBars-bar high
  maxExposure: number;
  trailStop: number;
  hardStop: number;
  trendBreak: number;    // 0 = off
  takeProfit: number;    // 0 = off
  maxHoldBars: number;   // 0 = off
  cooldownBars: number;
  brakeDD: number;       // 0 = off
  brakeCooldown: number;
  lastEntryStep: number;
  fallbackStep: number;
}

const PARAMS: Params = {
  "emaFast": 6,
  "emaSlow": 43,
  "minBars": 28,
  "momBars": 40,
  "momMin": 0.008,
  "rankBars": 72,
  "rankTopK": 3,
  "breakoutBars": 0,
  "breakoutTol": 0.0133,
  "dipMin": 0.012,
  "dipMax": 0.028,
  "dipBars": 48,
  "sizePct": 70,
  "momSizeRef": 0.014,
  "dipSizeMult": 0.6,
  "pyramidPct": 54,
  "pyramidBars": 10,
  "maxExposure": 0.8,
  "trailStop": 0.038,
  "hardStop": 0.022,
  "trendBreak": 0,
  "takeProfit": 0.1,
  "maxHoldBars": 107,
  "cooldownBars": 16,
  "brakeDD": 0.08,
  "brakeCooldown": 42,
  "lastEntryStep": 282,
  "fallbackStep": 238
};

const STEP_MS = 900_000;
const QTY = 10n ** 12n;
const START = 10n ** 12n;
const afterFee = (x: bigint) => (x * 9970n) / 10000n;
const value = (q: bigint, p: bigint) => (q * p) / QTY;

interface Candle { asset: string; t: number; o: bigint; h: bigint; l: bigint; c: bigint }

interface AssetState {
  closes: number[];
  latestClose: bigint;
  qty: bigint;
  pending: { side: 'buy' | 'sell'; amount: bigint; step: number } | null;
  entryRef: number;
  peakClose: number;
  entryStep: number;
  lastAddStep: number;
  cooldownUntil: number;
  fallbackHeld: boolean;
}

class Strategy {
  p: Params;
  assets = new Map<string, AssetState>();
  btc: bigint = START;
  t0: number | null = null;
  peakEquity = 1;
  brakeUntil = -1;
  trades = 0;
  fallbackDone = false;

  constructor(params: Params = DEFAULT_PARAMS) { this.p = params; }

  st(asset: string): AssetState {
    let s = this.assets.get(asset);
    if (!s) {
      s = { closes: [], latestClose: 0n, qty: 0n, pending: null, entryRef: 0, peakClose: 0, entryStep: -1, lastAddStep: -1, cooldownUntil: -1, fallbackHeld: false };
      this.assets.set(asset, s);
    }
    return s;
  }

  equityBig(): bigint {
    let e = this.btc;
    for (const s of this.assets.values()) if (s.qty > 0n && s.latestClose > 0n) e += value(s.qty, s.latestClose);
    return e;
  }

  exposure(): number {
    const e = this.equityBig();
    if (e === 0n) return 0;
    let pos = 0n;
    for (const s of this.assets.values()) if (s.qty > 0n && s.latestClose > 0n) pos += value(s.qty, s.latestClose);
    return Number(pos) / Number(e);
  }

  applyPending(s: AssetState, step: number, open: bigint): void {
    const p = s.pending;
    if (!p) return;
    s.pending = null;
    if (p.step !== step - 1) return;
    if (p.side === 'buy') {
      const q = (afterFee(p.amount) * QTY) / open;
      if (q === 0n) return;
      this.btc -= p.amount;
      s.qty += q;
      this.trades++;
    } else {
      this.btc += afterFee(value(p.amount, open));
      s.qty -= p.amount;
      this.trades++;
      if (s.qty === 0n) { s.entryStep = -1; s.fallbackHeld = false; }
    }
  }

  ema(closes: number[], n: number): number {
    const k = 2 / (n + 1);
    let e = closes[0]!;
    for (let i = 1; i < closes.length; i++) e = closes[i]! * k + e * (1 - k);
    return e;
  }

  mom(s: AssetState, bars: number): number {
    const n = s.closes.length;
    return n > bars ? s.closes[n - 1]! / s.closes[n - 1 - bars]! - 1 : -Infinity;
  }

  rankOf(asset: string): number {
    const mine = this.mom(this.st(asset), this.p.rankBars);
    let rank = 1;
    for (const [a, s] of this.assets) if (a !== asset && this.mom(s, this.p.rankBars) > mine) rank++;
    return rank;
  }

  decide(cd: Candle): string {
    const p = this.p;
    this.t0 ??= cd.t;
    const step = Math.round((cd.t - this.t0) / STEP_MS);
    const s = this.st(cd.asset);
    this.applyPending(s, step, cd.o);
    s.latestClose = cd.c;
    const c = Number(cd.c) / 1e12;
    const o = Number(cd.o) / 1e12;
    s.closes.push(c);
    const n = s.closes.length;

    const eq = Number(this.equityBig()) / 1e12;
    if (eq > this.peakEquity) this.peakEquity = eq;
    const dd = this.peakEquity > 0 ? (this.peakEquity - eq) / this.peakEquity : 0;
    const braked = p.brakeDD > 0 && dd >= p.brakeDD;

    if (s.qty > 0n) {
      if (c > s.peakClose) s.peakClose = c;
      const heldBars = step - s.entryStep;
      const emaF = this.ema(s.closes, Math.min(p.emaFast, n));
      const exit =
        braked ||
        c <= s.peakClose * (1 - p.trailStop) ||
        c <= s.entryRef * (1 - p.hardStop) ||
        (p.trendBreak > 0 && c < emaF * (1 - p.trendBreak)) ||
        (p.takeProfit > 0 && c >= s.entryRef * (1 + p.takeProfit)) ||
        (p.maxHoldBars > 0 && heldBars >= p.maxHoldBars) ||
        (s.fallbackHeld && heldBars >= 6);
      if (exit) {
        if (braked) this.brakeUntil = step + p.brakeCooldown;
        s.cooldownUntil = step + p.cooldownBars;
        const E = this.equityBig();
        let q = s.latestClose > 0n ? (E * QTY) / s.latestClose : 0n;
        if (q >= s.qty) q = s.qty;
        if (q > 0n) { s.pending = { side: 'sell', amount: q, step }; return '{"action":"sell","pct":100}'; }
        return '{"action":"hold"}';
      }
      // Pyramiding: add when price makes a fresh high and trend holds.
      if (p.pyramidPct > 0 && !s.pending && step - s.lastAddStep >= p.pyramidBars && step <= p.lastEntryStep && step >= this.brakeUntil) {
        const hi = Math.max(...s.closes.slice(-p.pyramidBars));
        const emaS = this.ema(s.closes, Math.min(p.emaSlow, n));
        if (c >= hi && c > emaS && this.exposure() + p.pyramidPct / 100 <= p.maxExposure + 1e-9) {
          const r = this.buy(s, step, c, p.pyramidPct, false, true);
          if (r.includes('buy')) return r;
        }
      }
      return '{"action":"hold"}';
    }

    if (step > p.lastEntryStep || step < this.brakeUntil || step < s.cooldownUntil || s.pending) return '{"action":"hold"}';

    if (n >= p.minBars) {
      const emaF = this.ema(s.closes, Math.min(p.emaFast, n));
      const emaS = this.ema(s.closes, Math.min(p.emaSlow, n));
      const mMid = (this.mom(s, p.momBars) + this.mom(s, Math.max(8, Math.floor(p.momBars / 2)))) / 2;
      const mShort = this.mom(s, Math.max(4, Math.floor(p.momBars / 3)));
      const trendStrength = c / emaS - 1;
      const uptrend = c > emaS && emaF > emaS;
      let enter = false;
      let dipEnter = false;
      if (uptrend && mMid >= p.momMin && mShort > -0.002 && this.rankOf(cd.asset) <= p.rankTopK) {
        if (p.breakoutBars > 0 && n >= p.breakoutBars) {
          const hi = Math.max(...s.closes.slice(-p.breakoutBars));
          enter = c >= hi * (1 - p.breakoutTol);
        } else enter = true;
      }
      // Dip entry: price pulled back below the fast EMA inside an intact uptrend, turning up.
      if (!enter && p.dipMin > 0 && uptrend && c > o && this.rankOf(cd.asset) <= p.rankTopK) {
        const below = 1 - c / emaF;
        dipEnter = below >= p.dipMin && below <= p.dipMax && mMid > -0.01;
        enter = dipEnter;
      }
      if (enter) {
        let pct = p.sizePct;
        if (dipEnter) pct = Math.min(100, Math.round(p.sizePct * p.dipSizeMult));
        else if (p.momSizeRef > 0) pct = Math.max(20, Math.min(100, Math.round(p.sizePct * (0.5 + Math.max(0, trendStrength) / p.momSizeRef))));
        pct = Math.min(pct, Math.floor((p.maxExposure - this.exposure()) * 100));
        if (pct >= 20) return this.buy(s, step, c, pct, false, false);
      }
    }

    if (!this.fallbackDone && this.trades === 0 && step >= p.fallbackStep) {
      let best: string | null = null, bestMom = -Infinity;
      for (const [a, st2] of this.assets) {
        const m = this.mom(st2, p.momBars);
        if (m > bestMom) { bestMom = m; best = a; }
      }
      if (best === cd.asset) {
        this.fallbackDone = true;
        return this.buy(s, step, c, 20, true, false);
      }
    }
    return '{"action":"hold"}';
  }

  buy(s: AssetState, step: number, c: number, pct: number, fallback: boolean, isAdd: boolean): string {
    const E = this.equityBig();
    const spend = (E * BigInt(pct)) / 100n;
    let waiting = 0n;
    for (const st2 of this.assets.values()) if (st2.pending?.side === 'buy') waiting += st2.pending.amount;
    if (spend > this.btc - waiting || spend === 0n) return '{"action":"hold"}';
    s.pending = { side: 'buy', amount: spend, step };
    if (!isAdd) {
      s.entryRef = c;
      s.peakClose = c;
      s.entryStep = step;
      s.fallbackHeld = fallback;
    }
    s.lastAddStep = step;
    return `{"action":"buy","pct":${pct}}`;
  }
}

const strat = new Strategy(PARAMS);

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

const HOLD = '{"action":"hold"}';

function decide(line: string): string {
  let c: { asset?: unknown; t?: unknown; open?: unknown; high?: unknown; low?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, high, low, close } = c;
  const price = (x: unknown): x is string => typeof x === 'string' && /^[0-9]{1,20}$/.test(x);
  if (typeof asset !== 'string' || !Number.isSafeInteger(t) || !price(open) || !price(high) || !price(low) || !price(close)) return HOLD;
  return strat.decide({ asset, t: t as number, o: BigInt(open), h: BigInt(high), l: BigInt(low), c: BigInt(close) });
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(decide(line) + '\n')) await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
}
