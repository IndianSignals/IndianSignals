import type { Db, Document } from "mongodb";

const r2 = (n: number): number => Math.round(n * 100) / 100;
const f = (n: number): string => r2(n).toFixed(2);

type Lvl = { label: string; price: number; reason: string; data: Record<string, number | string | null> };

function reconstruct(d: Document): Lvl[] | null {
  const entry = Number(d["entry"]?.ideal);
  const sl = Number(d["stopLoss"]?.price);
  const tp = d["takeProfit"] as { tp1: number | null; tp2: number | null; tp3: number | null } | undefined;
  const long = d["direction"] === "LONG";
  if (!Number.isFinite(entry) || !Number.isFinite(sl) || !tp) return null;
  const risk = Math.abs(entry - sl);
  const out: Lvl[] = [
    {
      label: "ENTRY", price: r2(entry),
      reason: `${String(d["entry"]?.trigger ?? "NIFTY ORB setup")} Entry = close of the signal's 5m candle (${f(entry)}).`,
      data: { reconstructed: "yes" },
    },
    {
      label: "STOP", price: r2(sl),
      reason: `Stop ${f(sl)} = entry ${long ? "-" : "+"} risk ${f(risk)} pts (recent 5m swing + 0.15xATR, bounded 0.8-2xATR). Exact ATR/swing were not stored for this older signal.`,
      data: { risk: r2(risk), reconstructed: "yes" },
    },
  ];
  ([["TP1", tp.tp1, 1], ["TP2", tp.tp2, 2], ["TP3", tp.tp3, 3]] as const).forEach(([label, price, m]) => {
    if (price == null) return;
    out.push({
      label, price: r2(price),
      reason: `${label} = entry ${long ? "+" : "-"} ${m} x risk (${f(risk)}) = ${f(price)}. Reward:risk = ${m}:1.`,
      data: { rMultiple: m, risk: r2(risk), reconstructed: "yes" },
    });
  });
  return out;
}

/** Adds levelReasons to older NIFTY ORB signals (history + latest) that do not have them. Safe to run repeatedly. */
export async function backfillLevelReasons(db: Db): Promise<number> {
  let n = 0;
  for (const name of ["engine_signals", "engine_latest"]) {
    const col = db.collection(name);
    const cur = col.find({
      "strategy.version": "nifty-orb-v1",
      direction: { $in: ["LONG", "SHORT"] },
      "stopLoss.price": { $ne: null },
      levelReasons: { $exists: false },
    });
    for await (const d of cur) {
      const lr = reconstruct(d);
      if (!lr) continue;
      await col.updateOne({ _id: d._id }, { $set: { levelReasons: lr } });
      n++;
    }
  }
  return n;
                                 }
