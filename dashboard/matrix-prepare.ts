import { realpathSync } from "node:fs";
import { parseArgs } from "node:util";
import { FlightStore } from "../src/flights/storage.js";
import { openReadWrite } from "../src/sqlite.js";
import { initMatrix } from "./matrix-collect.js";

// Offline only. The owner's cost override is explicit so opening another database never changes its rates.
const { values } = parseArgs({ options: { db: { type: "string" }, "free-swo": { type: "boolean" } } });
if (!values.db) throw Error("Expected --db with an existing dashboard database");
const path = realpathSync(values.db);
const db = openReadWrite(path);
try {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='airfare_dashboard_costs'").get())
    throw Error("Expected an existing dashboard database");
  const store = new FlightStore(path);
  store.close();
  initMatrix(db);
  db.exec("BEGIN IMMEDIATE");
  if (values["free-swo"]) {
    const result = db
      .prepare("UPDATE airfare_dashboard_costs SET parking_minor=0 WHERE airport='SWO' AND currency='USD'")
      .run();
    if (result.changes !== 1) throw Error("Expected an existing SWO USD cost row");
  }
  if (
    db.prepare("PRAGMA integrity_check").get()?.integrity_check !== "ok" ||
    db.prepare("PRAGMA foreign_key_check").get()
  )
    throw Error("Database checks failed");
  db.exec("COMMIT");
  console.log("Matrix schema ready. Integrity and foreign keys OK.");
} finally {
  if (db.isTransaction) db.exec("ROLLBACK");
  db.close();
}
