import type { Candle } from "../../shared/market.js";

/**
 * NIFTY 50 intraday direction engine for an OPTIONS-BUYING workflow.
 * Input candles must be CLOSED candles, oldest first, in Asia/Kolkata session time.
 * Returns UNDERLYING (NIFTY spot/index) levels, not option-premium levels.
 * Option contract selection and premium execution must be handled separately
 * using live NFO bid/ask, LTP, volume, OI and Greeks.
 */
export type NiftySide = "CE" | "PE" | "NO_TRADE";
export interface LevelReason {
  label: "ENTRY" | "ENTRY_ZONE" | "STOP" | "TP1" | "TP2" | "TP3";
  price: number;
  reason: string;
  data: Record<string, number | string | null>;
}
export interface NiftyPlan {
  symbol: "NIFTY";
  side: NiftySide;
  score: number;
  reason: string;
  confirmations: string[];
  warnings: string[];
    underlying: { entry: number | null; stopLoss: number | null; targets: [number, number, number] | null };
  levelReasons?: LevelReason[];
  metrics: { ema20_15m: number | null; ema50_15m: number | null; rsi5m: number | null; atr5m: number | null; vwap5m: number | null; volumeRatio: number | null; openingRangeHigh: number | null; openingRangeLow: number | null };
}

const finite = (n: number): boolean => Number.isFinite(n);
const round = (n: number): number => Math.round(n * 100) / 100;
const istParts = (ts: number) => {
  const d = new Date(ts + 330 * 60_000);
  return { day: `${d.getUTCFullYear()}-${d.getUTCMonth()}-${d.getUTCDate()}`, minute: d.getUTCHours() * 60 + d.getUTCMinutes() };
};
function ema(values: number[], period: number): number | null {
  if (values.length < period) return null;
  const k = 2 / (period + 1);
  let out = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < values.length; i++) out = values[i]! * k + out * (1 - k);
  return finite(out) ? out : null;
}
function rsi(values: number[], period = 14): number | null {
  if (values.length <= period) return null;
  let gain = 0, loss = 0;
  for (let i = 1; i <= period; i++) { const d = values[i]! - values[i - 1]!; gain += Math.max(0, d); loss += Math.max(0, -d); }
  gain /= period; loss /= period;
  for (let i = period + 1; i < values.length; i++) {
    const d = values[i]! - values[i - 1]!;
    gain = (gain * (period - 1) + Math.max(0, d)) / period;
    loss = (loss * (period - 1) + Math.max(0, -d)) / period;
  }
  if (loss === 0) return 100;
  return 100 - 100 / (1 + gain / loss);
}
function atr(c: Candle[], period = 14): number | null {
  if (c.length <= period) return null;
  const tr: number[] = [];
  for (let i = 1; i < c.length; i++) {
    const x = c[i]!, p = c[i - 1]!;
    tr.push(Math.max(x.high - x.low, Math.abs(x.high - p.close), Math.abs(x.low - p.close)));
  }
  const tail = tr.slice(-period);
  return tail.length === period ? tail.reduce((a, b) => a + b, 0) / period : null;
}
function sessionVwap(c: Candle[]): number | null {
  if (!c.length) return null;
  const day = istParts(c[c.length - 1]!.timestamp).day;
  const session = c.filter(x => istParts(x.timestamp).day === day);
  let pv = 0, vol = 0;
  for (const x of session) {
    if (!(x.volume > 0)) continue;
    pv += ((x.high + x.low + x.close) / 3) * x.volume;
    vol += x.volume;
  }
  return vol > 0 ? pv / vol : null;
}
function openingRange(c: Candle[]): { high: number; low: number } | null {
  if (!c.length) return null;
  const day = istParts(c[c.length - 1]!.timestamp).day;
  // NSE regular session starts 09:15 IST. First 15 minutes = 3 x 5m bars.
  const first = c.filter(x => {
    const p = istParts(x.timestamp);
    return p.day === day && p.minute >= 555 && p.minute < 570;
  });
  if (first.length < 3) return null;
  return { high: Math.max(...first.map(x => x.high)), low: Math.min(...first.map(x => x.low)) };
}
function volumeRatio(c: Candle[], period = 20): number | null {
  if (c.length < period + 1) return null;
  const prev = c.slice(-(period + 1), -1).map(x => x.volume);
  const avg = prev.reduce((a, b) => a + b, 0) / prev.length;
  return avg > 0 ? c[c.length - 1]!.volume / avg : null;
}
function noTrade(reason: string, metrics: NiftyPlan["metrics"], warnings: string[] = []): NiftyPlan {
  return { symbol: "NIFTY", side: "NO_TRADE", score: 0, reason, confirmations: [], warnings, underlying: { entry: null, stopLoss: null, targets: null }, metrics };
}

export function buildNiftyOptionsSignal(input: { candles5m: Candle[]; candles15m: Candle[]; now?: number; minScore?: number }): NiftyPlan {
  const c5 = input.candles5m;
  const c15 = input.candles15m;
  const last = c5[c5.length - 1];
  const closes15 = c15.map(x => x.close);
  const e20 = ema(closes15, 20), e50 = ema(closes15, 50);
  const closes5 = c5.map(x => x.close);
  const r = rsi(closes5), a = atr(c5), vwap = sessionVwap(c5), vr = volumeRatio(c5), or = openingRange(c5);
  const metrics: NiftyPlan["metrics"] = { ema20_15m: e20, ema50_15m: e50, rsi5m: r, atr5m: a, vwap5m: vwap, volumeRatio: vr, openingRangeHigh: or?.high ?? null, openingRangeLow: or?.low ?? null };
  if (c5.length < 60 || c15.length < 60 || !last || e20 === null || e50 === null || r === null || a === null || vwap === null || vr === null || !or) {
    return noTrade("Insufficient or unavailable closed-candle data; wait for valid 5m/15m history and completed opening range.", metrics);
  }
  const now = input.now ?? Date.now();
  const age = now - last.timestamp;
  if (age > 2 * 5 * 60_000 || age < -60_000) return noTrade("Latest 5m candle is stale or has an invalid future timestamp.", metrics);
  const p = c5[c5.length - 2];
  if (!p) return noTrade("Previous 5m candle unavailable.", metrics);
  const trendUp = e20 > e50 && c15[c15.length - 1]!.close > e20;
  const trendDown = e20 < e50 && c15[c15.length - 1]!.close < e20;
  const longBreak = last.close > or.high && p.close <= or.high;
  const shortBreak = last.close < or.low && p.close >= or.low;
  // Retest confirmation: current candle probes the broken level and closes back beyond it.
  const longRetest = last.low <= or.high && last.close > or.high;
  const shortRetest = last.high >= or.low && last.close < or.low;
  const volOK = vr >= 1.2;
  const longMom = r >= 55 && r <= 72;
  const shortMom = r <= 45 && r >= 28;
  const longVwap = last.close > vwap;
  const shortVwap = last.close < vwap;
  const long = trendUp && (longBreak || longRetest) && volOK && longMom && longVwap;
  const short = trendDown && (shortBreak || shortRetest) && volOK && shortMom && shortVwap;
  if (long === short) return noTrade("No aligned trend + opening-range breakout/retest + momentum + VWAP + volume setup.", metrics);

  const side = long ? 1 : -1;
  const confirmations = [
    long ? "15m EMA20 above EMA50 and price above EMA20" : "15m EMA20 below EMA50 and price below EMA20",
    long ? "5m close above opening-range high" : "5m close below opening-range low",
    long ? "5m RSI between 55 and 72" : "5m RSI between 28 and 45",
    long ? "Price above session VWAP" : "Price below session VWAP",
    `Volume ${vr.toFixed(2)}x its prior 20-bar average (minimum 1.20x)`,
  ];
  let score = 60 + (longBreak || shortBreak ? 10 : 5) + (volOK ? 10 : 0) + (longVwap || shortVwap ? 5 : 0) + (longMom || shortMom ? 5 : 0);
  score = Math.min(90, score);
  if (score < (input.minScore ?? 75)) return noTrade(`Setup score ${score} is below configured minimum ${input.minScore ?? 75}.`, metrics);

  const entry = last.close;
  const recent = c5.slice(-4, -1);
  const swing = side > 0 ? Math.min(...recent.map(x => x.low)) : Math.max(...recent.map(x => x.high));
  const structuralDist = Math.abs(entry - swing) + 0.15 * a;
  const risk = Math.max(0.8 * a, Math.min(2 * a, structuralDist));
  const stop = entry - side * risk;
    const targets: [number, number, number] = [1, 2, 3].map(x => round(entry + side * risk * x)) as [number, number, number];

  // ---- Per-level reasons (all numbers come from the data used above) ----
  const f = (n: number): string => round(n).toFixed(2);
  const mins = istParts(last.timestamp).minute;
  const hhmm = `${String(Math.floor(mins / 60)).padStart(2, "0")}:${String(mins % 60).padStart(2, "0")}`;
  const orLevel = long ? or.high : or.low;
  const orName = long ? "opening-range high" : "opening-range low";
  const clampNote = structuralDist < 0.8 * a
    ? `raised to the 0.8xATR minimum (${f(0.8 * a)})`
    : structuralDist > 2 * a
      ? `capped at the 2xATR maximum (${f(2 * a)})`
      : "inside the 0.8-2xATR band, used as is";
  const levelReasons: LevelReason[] = [
    {
      label: "ENTRY", price: round(entry),
      reason: `Close of the latest closed 5m candle (${hhmm} IST) = ${f(entry)}. It closed ${long ? "above" : "below"} the ${orName} ${f(orLevel)} (${longBreak || shortBreak ? "fresh breakout" : "retest"}), with 15m EMA20 ${f(e20)} ${long ? ">" : "<"} EMA50 ${f(e50)}, VWAP ${f(vwap)}, RSI ${r.toFixed(1)}, volume ${vr.toFixed(2)}x.`,
      data: { candleTime: hhmm, close: round(entry), orLevel: round(orLevel), ema20_15m: round(e20), ema50_15m: round(e50), vwap: round(vwap), rsi5m: round(r), volumeRatio: round(vr) },
    },
    {
      label: "ENTRY_ZONE", price: round(entry),
      reason: `Entry zone = entry +/- 0.15xATR(14, 5m) = +/-${f(0.15 * a)} pts (ATR ${f(a)}). Skip the trade if price is outside this zone.`,
      data: { min: round(entry - 0.15 * a), max: round(entry + 0.15 * a), atr5m: round(a) },
    },
    {
      label: "STOP", price: round(stop),
      reason: `Stop = entry ${long ? "-" : "+"} risk ${f(risk)} pts = ${f(stop)}. Risk = |entry - ${long ? "lowest low" : "highest high"} of last 3 closed 5m candles (${f(swing)})| + 0.15xATR = ${f(structuralDist)}; ${clampNote}. Invalid if NIFTY closes ${long ? "below" : "above"} ${f(stop)}.`,
      data: { swing: round(swing), structuralDist: round(structuralDist), atr5m: round(a), minRisk: round(0.8 * a), maxRisk: round(2 * a), risk: round(risk) },
    },
    ...([1, 2, 3] as const).map((m, i): LevelReason => ({
      label: (["TP1", "TP2", "TP3"] as const)[i]!,
      price: targets[i]!,
      reason: `TP${m} = entry ${long ? "+" : "-"} ${m} x risk (${f(risk)}) = ${f(targets[i]!)}. Reward:risk = ${m}:1.`,
      data: { rMultiple: m, risk: round(risk), entry: round(entry) },
    })),
  ];
  return {
    symbol: "NIFTY", side: long ? "CE" : "PE", score,
    reason: long ? "Bullish 15m trend with confirmed 5m opening-range breakout/retest." : "Bearish 15m trend with confirmed 5m opening-range breakdown/retest.",
    confirmations, warnings: ["Levels are NIFTY underlying points, not option premium prices.", "Use a liquid ATM or one-strike ITM contract only after checking live bid/ask, volume, OI, IV and Greeks.", "No trade if live option spread is wide, quote is stale, or estimated net reward after costs is below 1:2."],
            underlying: { entry: round(entry), stopLoss: round(stop), targets }, metrics,
    levelReasons: levelReasons.map((l): LevelReason => ({
      ...l,
      reason: `${l.reason} Indicators at signal: 15m EMA20 ${f(e20)} / EMA50 ${f(e50)} (${long ? "bullish" : "bearish"} stack), 5m RSI(14) ${r.toFixed(1)}, session VWAP ${f(vwap)} (price ${f(last.close)} ${long ? "above" : "below"}), ATR(14) ${f(a)}, volume ${vr.toFixed(2)}x 20-bar avg, opening range ${f(or.low)}-${f(or.high)}.`,
      data: {
        ...l.data,
        ind_ema20_15m: round(e20),
        ind_ema50_15m: round(e50),
        ind_rsi5m: round(r),
        ind_vwap: round(vwap),
        ind_atr5m: round(a),
        ind_volumeRatio: round(vr),
        ind_orHigh: round(or.high),
        ind_orLow: round(or.low),
        ind_price: round(last.close),
      },
    })),
  };
}
