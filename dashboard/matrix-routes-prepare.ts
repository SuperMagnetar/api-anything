import { parseArgs } from "node:util";
import { matrixWorker } from "./matrix-collect.js";
import { initMatrixMonitor } from "./matrix-monitor.js";
import { configureRoutes } from "./matrix-routes.js";

const {
  values: { db: file },
} = parseArgs({ options: { db: { type: "string" } } });
if (!file) throw Error("Expected --db");
await matrixWorker(file, async (db, store) => {
  initMatrixMonitor(db);
  configureRoutes(db, store);
});
