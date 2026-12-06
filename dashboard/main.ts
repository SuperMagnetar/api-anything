import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { authorizedCalendarProvider, nativeCalendarProvider } from "../src/flights/index.js";
import { dashboardServer } from "./server.js";
import { DashboardState } from "./state.js";

const { values } = parseArgs({
  options: {
    demo: { type: "boolean" },
    "scheduler-controls": { type: "boolean" },
    db: { type: "string" },
    port: { type: "string", default: "8788" },
    "native-calendar-site": { type: "string" },
    "authorized-calendar-site": { type: "string" },
  },
});
const port = Number(values.port);
const calendarSite = values["authorized-calendar-site"];
const nativeSite = values["native-calendar-site"];
if (
  (values.demo && values["scheduler-controls"]) ||
  (calendarSite && (values.demo || nativeSite)) ||
  (!values.demo && !values.db) ||
  !Number.isInteger(port) ||
  port < 1 ||
  port > 65_535
) {
  console.error(
    "Usage: npm run dashboard -- --demo [--db PATH] | --db PATH [--port 8788] [--scheduler-controls] [--native-calendar-site SITE | --authorized-calendar-site SITE]",
  );
  process.exit(2);
}

const temporary = values.demo && !values.db ? mkdtempSync(join(tmpdir(), "airfare-dashboard-")) : undefined;
try {
  const file = temporary ? join(temporary, "demo.sqlite") : resolve(values.db!);
  if (!temporary && !statSync(file).isFile()) throw Error("Select an existing FlightStore SQLite file.");
  const calendarProvider = nativeSite
    ? nativeCalendarProvider(nativeSite)
    : calendarSite
      ? authorizedCalendarProvider(calendarSite)
      : undefined;
  const state = new DashboardState(
    file,
    Boolean(values.demo),
    Date.now,
    Boolean(temporary),
    values["scheduler-controls"],
  );
  const server = dashboardServer(state, calendarProvider);
  const close = () =>
    server.close(() => {
      state.close();
      if (temporary) rmSync(temporary, { recursive: true, force: true });
    });
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
  server.once("error", (error) => {
    console.error(error.message);
    close();
    process.exitCode = 1;
  });
  server.listen(port, "127.0.0.1", () => console.log(`Fare Atlas at http://127.0.0.1:${port}`));
} catch {
  if (temporary) rmSync(temporary, { recursive: true, force: true });
  console.error("Could not open the dashboard database.");
  process.exitCode = 1;
}
