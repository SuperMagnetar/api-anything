import { parseArgs } from "node:util";
import { openReadOnly } from "../src/sqlite.js";
import { matrixStatus } from "./matrix-status.js";

const {
  values: { db: file },
} = parseArgs({ options: { db: { type: "string" } } });
if (!file) throw Error("Expected --db with a dashboard database");
const db = openReadOnly(file);
try {
  db.exec("BEGIN");
  const info = matrixStatus(db, Date.now()) ?? { status: "unprepared" };
  console.log(JSON.stringify(info, null, 2));
} finally {
  db.close();
}
