import { parseArgs } from "node:util";
import { matrixWorker, saveMatrixBudget } from "./matrix-collect.js";
import { initMatrixMonitor, monitorWindows } from "./matrix-monitor.js";
import { day } from "./model.js";

// Enrollment is a snapshot. Later watch imports and route edits need their own review.
const {
  values: { db: file, watch: ids, "daily-attempts": daily },
} = parseArgs({
  options: { db: { type: "string" }, "daily-attempts": { type: "string" }, watch: { type: "string", multiple: true } },
});
if (!file || !ids?.length || new Set(ids).size !== ids.length) throw Error("Expected --db and distinct --watch IDs");
await matrixWorker(file, async (db, store) => {
  initMatrixMonitor(db);
  db.exec("BEGIN IMMEDIATE");
  try {
    if (db.prepare("SELECT mode FROM matrix_monitor_control").get()?.mode !== "stopped")
      throw Error("Preparation requires stopped Matrix monitoring");
    if (daily !== undefined) saveMatrixBudget(db, Number(daily));
    const watches = store.watches.list();
    let batches = 0;
    const anchor = day(Date.now());
    for (const id of ids) {
      const watch = watches.find((w) => w.id === id);
      if (!watch || db.prepare("SELECT 1 FROM airfare_dashboard_archived WHERE watch_id=?").get(id))
        throw Error("Unknown or archived watch");
      const windows = monitorWindows(watch, anchor);
      if (!windows.length) throw Error("Unsupported or disabled Matrix watch");
      batches += windows.length;
      db.prepare("INSERT INTO matrix_monitor_watches VALUES (?,?) ON CONFLICT(watch_id) DO NOTHING").run(
        id,
        watch.destination,
      );
      if (
        db.prepare("SELECT destination FROM matrix_monitor_watches WHERE watch_id=?").get(id)?.destination !==
        watch.destination
      )
        throw Error("Watch destination changed");
    }
    if (db.prepare("SELECT count(*) n FROM matrix_monitor_watches").get()?.n !== ids.length)
      throw Error("Unexpected enrolled watches");
    db.exec("COMMIT");
    console.log(JSON.stringify({ mode: "stopped", watches: ids.length, batches }));
  } finally {
    if (db.isTransaction) db.exec("ROLLBACK");
  }
});
