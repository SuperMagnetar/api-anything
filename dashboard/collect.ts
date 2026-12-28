import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";
import { MatrixStop } from "../src/flights/calendar/matrix.js";
import { collectMatrix, matrixCommandFailure } from "./matrix-collect.js";
import { monitorOnce } from "./matrix-monitor.js";

try {
  const {
    values: { backend, db, watch, start, verify, "monitor-once": monitor },
  } = parseArgs({
    options: {
      "monitor-once": { type: "boolean" },
      backend: { type: "string" },
      db: { type: "string" },
      watch: { type: "string" },
      start: { type: "string" },
      verify: { type: "boolean", default: false },
    },
  });
  if (process.env.FARE_ATLAS_MATRIX !== "1" || backend !== "matrix" || !db) throw Error("Disabled");
  const controller = new AbortController();
  for (const name of ["SIGINT", "SIGTERM"]) process.once(name, () => controller.abort());
  if (monitor) {
    if (watch || start || verify || process.env.FARE_ATLAS_MATRIX_MONITOR !== "1") throw Error("Disabled");
    console.log(JSON.stringify(await monitorOnce(db, controller.signal, runMatrix)));
  } else {
    if (!watch) throw Error("Missing watch");
    const date = z.iso.date().parse(start ?? new Date().toISOString().slice(0, 10));
    console.log(JSON.stringify({ start: date, backend }));
    console.log(JSON.stringify(await collectMatrix(db, watch, date, controller.signal, runMatrix, { verify })));
  }
} catch (error) {
  if (error instanceof MatrixStop) console.error(JSON.stringify({ reason: error.reason, dates: error.dates }));
  console.error(
    "Collection stopped. Check opt-in, database, watch, dates, worker lock and cooldown. Review service restrictions before resuming.",
  );
  process.exitCode = 1;
}

function runMatrix(args: string[], signal: AbortSignal) {
  return new Promise<string>((resolve, reject) => {
    execFile(
      "/home/api/flight-testing/flight-cli/.venv312/bin/python",
      ["-I", "-B", fileURLToPath(new URL("./matrix_once.py", import.meta.url)), ...args],
      {
        signal,
        timeout: 120_000,
        killSignal: "SIGKILL",
        maxBuffer: 2 * 1024 * 1024,
        env: { HOME: process.env.HOME, PATH: "/usr/bin:/bin", LANG: "C.UTF-8", PYTHONDONTWRITEBYTECODE: "1" },
      },
      (error, stdout, stderr) => {
        const stop = matrixCommandFailure(error, stdout, stderr);
        if (stop) reject(stop);
        else resolve(stdout);
      },
    );
  });
}
