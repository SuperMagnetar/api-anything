import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { chromium } from "playwright-core";
import { browserChoice } from "../src/browser.ts";
import { FlightStore } from "../src/flights/storage.ts";
import { schedulerLimits } from "../src/flights/watch/scheduler-control.ts";
import { provider, SchedulerState, supported, windows } from "./calendar-scheduler-state.mjs";

function processFor(command, args, env = process.env) {
  const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (chunk) => {
    output = (output + chunk).slice(-16384);
  });
  child.stderr.resume();
  const finished = new Promise((resolve) => {
    child.once("error", () => resolve(-1));
    child.once("close", (code) => resolve(code ?? -1));
  });
  return {
    alive: () => child.exitCode === null && child.signalCode === null,
    output: () => output,
    finished,
    async close() {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      const killer = setTimeout(() => child.kill("SIGKILL"), 2000);
      try {
        await finished;
      } finally {
        clearTimeout(killer);
      }
    },
  };
}

async function waitFor(read, timeout) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const result = await read();
    if (result) return result;
    await sleep(100);
  }
  throw new Error("Local Chromium startup or collector readiness timed out.");
}

class BrowserRun {
  async open() {
    if (this.endpoint && this.chrome.alive()) return;
    if (this.chrome) await this.close();
    const binary = browserChoice()?.bin;
    if (!binary || !process.env.DISPLAY) throw new Error("Chromium and an X display are required.");
    this.dir = mkdtempSync(join(tmpdir(), "fare-atlas-scheduler-"));
    this.chrome = processFor(binary, [
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--remote-debugging-address=127.0.0.1",
      "--remote-debugging-port=0",
      "--window-size=1500,1000",
      `--user-data-dir=${this.dir}`,
      "about:blank",
    ]);
    this.endpoint = await waitFor(() => {
      try {
        const port = Number(readFileSync(join(this.dir, "DevToolsActivePort"), "utf8").split("\n")[0]);
        if (port > 0 && port <= 65535) return `http://127.0.0.1:${port}`;
      } catch {}
    }, 12000);
  }

  async run(file, watch, request) {
    await this.open();
    const browser = await chromium.connectOverCDP(this.endpoint, { noDefaults: true, timeout: 5000 });
    try {
      if (!browser.contexts()[0].pages().length) await browser.contexts()[0].newPage();
    } finally {
      await browser.close();
    }
    const env = { ...process.env, API_ANYTHING_CDP: this.endpoint, API_ANYTHING_CALENDAR_DOM: "1" };
    const script = (name, args) =>
      processFor(process.execPath, ["--import", "tsx", fileURLToPath(new URL(name, import.meta.url)), ...args], env);
    const collector = script("./passive-calendar.mjs", [file, "USD"]);
    let driver;
    let timer;
    try {
      await waitFor(() => collector.output().includes("collector ready"), 8000);
      driver = script("./calendar-browser-discovery.mjs", [
        file,
        watch.id,
        request.departure.from,
        request.departure.through,
        String(request.nights),
        "--missing",
      ]);
      const code = await Promise.race([
        driver.finished,
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(-1), 100000);
        }),
      ]);
      if (code !== 0) throw new Error("Guarded Chromium driver exited or reached its deadline.");
      const result = JSON.parse(driver.output().trim().split("\n").at(-1));
      const outcomes = collector
        .output()
        .split("\n")
        .filter((line) => line.startsWith("{"))
        .map((line) => {
          try {
            const { outcome, status, protocol, transport, reason, runId, covered, prices, elapsedMs } =
              JSON.parse(line);
            return { outcome, status, protocol, transport, reason, runId, covered, prices, elapsedMs };
          } catch {
            return undefined;
          }
        })
        .filter((row) => row?.outcome);
      return { ...result, collection: outcomes };
    } catch (error) {
      // Tear down the browser while the request guard still owns the tab on a timeout.
      await this.close();
      throw error;
    } finally {
      clearTimeout(timer);
      await driver?.close();
      await collector.close();
    }
  }

  async close() {
    await this.chrome?.close();
    if (this.dir) rmSync(this.dir, { recursive: true, force: true });
    this.endpoint = this.chrome = this.dir = undefined;
  }
}

const stopProvider =
  /cooldown|rate limit|challenge|consent|sign.in|robots|access|disallow|navigation left|navigation budget|guard failed|service worker|HTTP (?:401|403|429|451|503)/i;

async function main(file, command, args) {
  if (!file || !["status", "start", "serve", "once", "pause", "stop"].includes(command))
    throw new Error(
      "Usage: calendar-scheduler.mjs DB status|start|serve|once|pause|stop [--live] [--watch ID] [--max N]",
    );
  const { values } = parseArgs({
    args,
    options: {
      live: { type: "boolean" },
      watch: { type: "string", multiple: true },
      max: { type: "string" },
      window: { type: "string" },
      nights: { type: "string" },
    },
  });
  const service = command === "serve";
  const active = service || command === "start" || command === "once";
  const operational = active && command !== "once";
  const gap = operational ? schedulerLimits.minimumGapMs : 30_000;
  const max = Number(values.max ?? 2);
  if (active && (!values.live || (command === "once" && (!Number.isInteger(max) || max < 1 || max > 10))))
    throw new Error("Live execution requires --live. A bounded run accepts --max 1 through 10.");
  if (
    (values.window || values.nights) &&
    (command !== "once" || !/^\d{4}-\d{2}-\d{2}$/.test(values.window ?? "") || !Number.isInteger(Number(values.nights)))
  )
    throw new Error("A pilot window requires once --window YYYY-MM-DD --nights N.");
  if (!statSync(file).isFile()) throw new Error("Select an existing Fare Atlas database.");
  const store = new FlightStore(file);
  const state = new SchedulerState(file);
  const browser = new BrowserRun();
  let release;
  let heartbeat;
  let interrupted = false;
  const signal = () => {
    interrupted = true;
  };
  process.on("SIGINT", signal);
  process.on("SIGTERM", signal);
  const watches = () => store.watches.list().filter((watch) => !values.watch || values.watch.includes(watch.id));
  try {
    if (!active) {
      if (command !== "status") state.control(command === "pause" ? "paused" : "stopped");
      const status = state.status();
      const next = state.work(watches(), Date.now())[0];
      const probe = await store.claimProvider("calendar-browser-scheduler");
      probe?.();
      const timing = store.providerTiming(provider);
      console.log(
        JSON.stringify(
          {
            ...status,
            workerActive: !probe,
            providerCooldownUntilMs: timing.cooldownUntilMs ?? null,
            nextExecutionMs:
              status.mode === "running" && !probe && next
                ? Math.max(
                    next.next,
                    status.nextAtMs,
                    timing.cooldownUntilMs ?? 0,
                    (timing.lastCheckedAtMs ?? 0) + next.watch.minIntervalMs,
                  )
                : null,
            unsupportedWatchIds: watches()
              .filter((watch) => watch.enabled && !supported(watch))
              .map((watch) => watch.id),
          },
          null,
          2,
        ),
      );
      return;
    }
    const eligible = state.work(watches(), Date.now()).map(({ watch }) => watch.id);
    if (!service && !eligible.length) throw new Error("No eligible watches matched the selection.");
    if (values.watch?.some((id) => !eligible.includes(id)))
      throw new Error("Select only enabled, supported watches by their configured IDs.");
    release = await store.claimProvider("calendar-browser-scheduler");
    if (!release) throw new Error("Another scheduler is running.");
    state.recover();
    if (service) {
      state.heartbeat(Date.now());
      heartbeat = setInterval(() => state.heartbeat(Date.now()), 4000);
    } else state.control("running");
    const seen = new Set();
    const plans = (now) =>
      state.work(watches(), now, operational).map((work) => ({
        ...work,
        ...(values.window
          ? {
              request: windows(work.watch, new Date(now).toISOString().slice(0, 10)).find(
                (request) => request.departure.from === values.window && request.nights === Number(values.nights),
              ),
            }
          : {}),
      }));
    if (values.window && !plans(Date.now()).every((work) => work.request))
      throw new Error("The selected date and duration must match a planned window for each pilot watch.");
    let lastReportedMode;
    let attempted = 0;
    let providerFailures = 0;
    while (!interrupted && (service || (state.mode() === "running" && (command === "start" || attempted < max)))) {
      const mode = state.mode();
      if (service && mode !== lastReportedMode) {
        console.log(JSON.stringify({ event: "scheduler-mode", mode, limits: schedulerLimits }));
        lastReportedMode = mode;
      }
      if (mode !== "running") {
        await browser.close();
        providerFailures = 0;
        await sleep(2000);
        continue;
      }
      const now = Date.now();
      const work = plans(now).find(({ watch }) => !seen.has(watch.id));
      if (!work) {
        if (!service) break;
        await sleep(2000);
        continue;
      }
      const timing = store.providerTiming(provider);
      if ((timing.cooldownUntilMs ?? 0) > now) {
        state.control("paused");
        console.log(
          JSON.stringify({ status: "paused", outcome: "provider-cooldown", untilMs: timing.cooldownUntilMs }),
        );
        if (service) continue;
        break;
      }
      const budgetUntil = operational ? state.budgetUntil(now, schedulerLimits.dailyAttempts) : 0;
      if (budgetUntil) state.pace(budgetUntil);
      const next = Math.max(work.next, state.nextAt(), (timing.lastCheckedAtMs ?? 0) + work.watch.minIntervalMs);
      if (next > now) {
        if (command === "once" && work.next > now) break;
        await sleep(Math.min(next - now, 2000));
        continue;
      }
      if (!work.request) {
        state.advance(work, now, false, operational);
        continue;
      }
      const id = state.begin(work, now, gap);
      attempted++;
      if (command === "once") seen.add(work.watch.id);
      let result;
      try {
        const { jobId } = store.watches.queuePassiveWindow(work.watch.id, work.request, provider, now, work.cycle);
        const job = store.watches.job(jobId);
        result = { jobId, sent: 0 };
        Object.assign(
          result,
          job.status === "done"
            ? { status: "cached", outcome: job.outcome }
            : await browser.run(file, work.watch, work.request),
        );
        result.missingDates = store.watches.passiveMissingDates(jobId, work.request);
        result.coveredDates =
          Math.round(
            (Date.parse(work.request.departure.through) - Date.parse(work.request.departure.from)) / 86400000,
          ) +
          1 -
          result.missingDates.length;
        result.comparisonsQueued = state.comparisons(store, work.watch, jobId, Date.now());
      } catch (error) {
        result = { ...result, status: "failed", outcome: String(error.message).split("\n")[0] };
        await browser.close();
      }
      const rateLimited = result.collection?.some((row) => row.outcome === "rate-limited");
      const restricted =
        rateLimited ||
        stopProvider.test(result.outcome ?? "") ||
        result.collection?.some((row) => row.reason === "access-required");
      const classification = rateLimited ? "rate-limited" : result.collection?.findLast((row) => row.reason)?.reason;
      if (restricted) result.failure = classification ?? "provider-restriction";
      if (classification || !["cached", "complete"].includes(result.status)) {
        result.failure ??= classification ?? (result.sent ? "incomplete-calendar" : "browser-did-not-collect");
        if (result.jobId) store.watches.notePassiveFailure(result.jobId, result.failure);
      }
      if (result.sent === 0 && result.status === "stopped") await browser.close();
      if (result.failure === "provider-error") providerFailures++;
      else if (result.sent) providerFailures = 0;
      result.elapsedMs = Date.now() - now;
      result.metered = result.status !== "failed";
      state.pace(Date.now() + gap);
      state.finish(id, result);
      console.log(JSON.stringify({ watchId: work.watch.id, request: work.request, ...result }));
      if (providerFailures >= 2 || restricted) {
        if (state.mode() === "running") state.control("paused");
        console.log(
          JSON.stringify({
            status: "paused",
            outcome: providerFailures >= 2 ? "repeated-provider-errors" : "provider-restriction",
          }),
        );
        if (service) continue;
        break;
      }
      if (!values.window)
        state.advance(
          work,
          Date.now(),
          !["cached", "complete"].includes(result.status) &&
            work.tried < 1 &&
            !result.collection?.some((row) => ["provider-error", "unsupported-request"].includes(row.reason)),
          operational,
        );
    }
  } finally {
    if (release) {
      clearInterval(heartbeat);
      if (service) state.heartbeat(0);
      else if (state.mode() === "running") state.control("stopped");
      await browser.close();
      release();
    }
    state.close();
    store.close();
    process.off("SIGINT", signal);
    process.off("SIGTERM", signal);
  }
}

main(...process.argv.slice(2, 4), process.argv.slice(4)).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
