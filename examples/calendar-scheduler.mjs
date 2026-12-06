import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { chromium } from "playwright-core";
import { browserChoice } from "../src/browser.ts";
import { FlightStore } from "../src/flights/storage.ts";
import { schedulerLimits } from "../src/flights/watch/scheduler-control.ts";
import { provider, SchedulerState, supported, windows } from "./calendar-scheduler-state.mjs";

function processFor(command, args, env = process.env) {
  const child = spawn(command, args, { env, stdio: ["pipe", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (chunk) => {
    output = (output + chunk).slice(-16384);
  });
  child.stderr.resume();
  child.stdin.on("error", () => {});
  const finished = new Promise((resolve) => {
    child.once("error", () => resolve(-1));
    child.once("close", (code) => resolve(code ?? -1));
  });
  return {
    alive: () => child.exitCode === null && child.signalCode === null,
    output: () => output,
    take() {
      const value = output;
      output = "";
      return value;
    },
    send: (value) => child.stdin.write(`${JSON.stringify(value)}\n`),
    end: () => child.stdin.end(),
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

async function waitFor(read, timeout, message = "Local Chromium startup or collector readiness timed out.") {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const result = await read();
    if (result) return result;
    await sleep(100);
  }
  throw new Error(message);
}

export const routeKey = ({ origin, destination, adults, cabin, currency }) =>
  JSON.stringify([origin, destination, adults, cabin, currency]);

class BrowserRun {
  async open() {
    if (this.endpoint && this.chrome.alive()) return false;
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
    return true;
  }

  validRoute(now) {
    return (
      this.route?.ready &&
      this.chrome?.alive() &&
      this.route.driver.alive() &&
      this.route.collector.alive() &&
      this.route.attempts < 5 &&
      now - this.route.started < 13 * 3_600_000
    );
  }

  compatible(request, now = Date.now()) {
    return this.route?.key === routeKey(request) && this.validRoute(now);
  }

  async run(file, watch, request, reuse) {
    const reusedTab = reuse && this.compatible(request);
    if (!reusedTab) await this.endRoute();
    const setup = Date.now();
    const browserStarted = await this.open();
    try {
      if (reusedTab) {
        this.route.driver.send({
          watchId: watch.id,
          from: request.departure.from,
          through: request.departure.through,
          nights: request.nights,
        });
      } else {
        const browser = await chromium.connectOverCDP(this.endpoint, { noDefaults: true, timeout: 5000 });
        try {
          if (!browser.contexts()[0].pages().length) await browser.contexts()[0].newPage();
        } finally {
          await browser.close();
        }
        const env = { ...process.env, API_ANYTHING_CDP: this.endpoint, API_ANYTHING_CALENDAR_DOM: "1" };
        const script = (name, args) =>
          processFor(
            process.execPath,
            ["--import", "tsx", fileURLToPath(new URL(name, import.meta.url)), ...args],
            env,
          );
        const collector = script("./passive-calendar.mjs", [file, "USD"]);
        this.route = { collector, key: routeKey(request), started: Date.now(), attempts: 0 };
        await waitFor(() => collector.output().includes("collector ready"), 8000);
        this.route.driver = script("./calendar-browser-discovery.mjs", [
          file,
          watch.id,
          request.departure.from,
          request.departure.through,
          String(request.nights),
          "--missing",
          ...(reuse ? ["--route-session"] : []),
        ]);
      }
      const session = this.route;
      const setupMs = Date.now() - setup;
      const result = await waitFor(
        () => {
          const line = session.driver
            .output()
            .split("\n")
            .find((line, i, all) => i < all.length - 1 && line.startsWith("{"));
          if (!line && !session.driver.alive()) throw new Error("Guarded Chromium driver exited without a result.");
          if (line) {
            session.driver.take();
            return JSON.parse(line);
          }
        },
        100000,
        "Guarded Chromium driver reached its deadline.",
      );
      const outcomes = session.collector
        .take()
        .split("\n")
        .flatMap((line) => {
          if (!line.startsWith("{")) return [];
          try {
            const { outcome, status, protocol, transport, reason, runId, covered, prices, elapsedMs } =
              JSON.parse(line);
            return outcome ? [{ outcome, status, protocol, transport, reason, runId, covered, prices, elapsedMs }] : [];
          } catch {
            return [];
          }
        });
      session.attempts++;
      session.ready =
        result.retained &&
        !outcomes.some(
          (row) =>
            row.reason === "provider-error" || row.reason === "access-required" || row.outcome === "rate-limited",
        );
      if (!session.ready) await this.endRoute();
      return {
        ...result,
        collection: outcomes,
        reusedTab,
        tabStarts: reusedTab ? 0 : 1,
        browserStarts: Number(browserStarted),
        setupMs,
      };
    } catch (error) {
      await this.close(true);
      throw error;
    }
  }

  async endRoute() {
    const route = this.route;
    this.route = undefined;
    if (!route) return;
    route.driver?.end();
    if (route.driver) {
      let timer;
      try {
        await Promise.race([
          route.driver.finished,
          new Promise((resolve) => {
            timer = setTimeout(resolve, 2500);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
      // Dispose of Chromium before killing a driver that has not closed its guarded page.
      if (route.driver.alive()) {
        await this.chrome?.close();
        await route.driver.close();
      }
    }
    await route.collector.close();
  }

  async close(force = false) {
    if (force) await this.chrome?.close();
    await this.endRoute();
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
      const now = Date.now();
      const next = state.work(watches(), now, true)[0];
      const limits = state.limits();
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
                    state.nextAt(),
                    state.budgetUntil(now, limits.dailyAttempts),
                    state.lastAttemptEnd() + limits.minimumGapMs,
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
        console.log(JSON.stringify({ event: "scheduler-mode", mode, limits: state.limits() }));
        lastReportedMode = mode;
      }
      if (mode !== "running") {
        await browser.close();
        providerFailures = 0;
        await sleep(2000);
        continue;
      }
      const now = Date.now();
      const plan = plans(now).filter(({ watch }) => !seen.has(watch.id));
      const limits = state.limits();
      if (browser.route && (!limits.reuseRouteSessions || !browser.validRoute(now))) await browser.endRoute();
      const work =
        (limits.reuseRouteSessions &&
          plan.find((item) => item.next <= now && item.request && browser.compatible(item.request, now))) ||
        plan[0];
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
      const budgetUntil = state.budgetUntil(now, limits.dailyAttempts);
      if (command === "once" && budgetUntil) {
        console.log(JSON.stringify({ status: "budget", nextExecutionMs: budgetUntil }));
        break;
      }
      const next = Math.max(
        work.next,
        state.nextAt(),
        budgetUntil,
        operational ? state.lastAttemptEnd() + limits.minimumGapMs : 0,
        (timing.lastCheckedAtMs ?? 0) + work.watch.minIntervalMs,
      );
      if (next > now) {
        if (command === "once" && work.next > now) break;
        await sleep(Math.min(next - now, 2000));
        continue;
      }
      if (!work.request) {
        state.advance(work, now, false, operational);
        continue;
      }
      const interval = operational ? limits.minimumGapMs : gap;
      const id = state.begin(work, now, interval);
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
            : await browser.run(file, work.watch, work.request, limits.reuseRouteSessions),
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
      state.pace(Date.now() + interval);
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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(...process.argv.slice(2, 4), process.argv.slice(4)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
