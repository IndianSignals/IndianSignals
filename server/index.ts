import { loadConfig } from "./config/env.js";
import { createApp } from "./app.js";
import { connectMongoDB, ensureAdminUser } from "./db/mongodb.js";
import { createMarketData } from "./engine/angelMarketData.js";
import { MongoSignalStore } from "./engine/mongoStore.js";
import { EngineService } from "./engine/scanner.js";
import { MongoSettingsRepo, SettingsService } from "./engine/settingsStore.js";
import { MongoPresetRepo, PresetService } from "./engine/presetStore.js";
import { initPush } from "./engine/webpush.js";
import { startDailySummary } from "./engine/dailySummary.js";
import { backfillLevelReasons } from "./engine/levelReasons.js";

const config = loadConfig();

const db = await connectMongoDB();
await ensureAdminUser(db);
await initPush(db).catch((e: unknown) => console.warn(`[push] disabled: ${e instanceof Error ? e.message : String(e)}`));

const store = new MongoSignalStore(db);
await store.ensureIndexes();
await backfillLevelReasons(db)
  .then((n) => console.log(`[levels] backfilled reasons on ${n} older signals`))
  .catch((e: unknown) => console.warn(`[levels] backfill skipped: ${e instanceof Error ? e.message : String(e)}`));

const settingsRepo = new MongoSettingsRepo(db);
await settingsRepo.ensureIndexes();
const settings = new SettingsService(settingsRepo);
const presets = new PresetService(new MongoPresetRepo(db));

const engine = new EngineService(
    {
    market: createMarketData(),
        store,
    exchange: "angelone",
    activeSettings: async () => {
      const a = await settings.getActive();
      return a ? { version: a.version, settings: a.settings, requiredData: a.preset?.requiredData ?? [] } : null;
    },
  },
  {
    symbols: config.scan.symbols,
    timeframe: config.scan.timeframe,
    minScore: config.scan.minScore,
    concurrency: config.scan.concurrency,
    candleLimit: 500,
  },
);

engine.startTracker(10_000);
startDailySummary(store, db);
const selfUrl = process.env.RENDER_EXTERNAL_URL;
if (selfUrl) {
  setInterval(() => {
    fetch(`${selfUrl}/api/v1/health`).catch(() => {});
  }, 4 * 60 * 1000).unref();
}

if (config.scan.enabled) {
  engine.start(config.scan.intervalMs);
  console.log(`[engine] auto-scan every ${Math.round(config.scan.intervalMs / 1000)}s: ${config.scan.symbols.join(",")} ${config.scan.timeframe}`);
} else {
  console.log("[engine] auto-scan disabled (set AUTO_SCAN_ENABLED=true to enable)");
}

const server = createApp(config, { engine, store, settings, presets }).listen(config.port, config.host, () => {
  console.log(
    `[coingabbarsignals] ${config.appEnv} • http://${config.host}:${config.port}`
  );
});
const shutdown = (): void => {
  engine.stop();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
