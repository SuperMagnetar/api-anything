import { statSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { FlightStore } from "../src/flights/storage.ts";
import { Permits } from "../src/jobs.ts";
import { BrowserHost, BrowserRun, routeKey } from "./calendar-scheduler-browser.mjs";
import { provider, SchedulerState, supported, windows } from "./calendar-scheduler-state.mjs";

export { routeKey };

const stopProvider =
  /cooldown|rate limit|challenge|consent|sign.in|robots|access|disallow|navigation left|navigation budget|guard failed|service worker|HTTP (?:401|403|429|451|503)/i;

export function calendarSuspension(result) {
  if (result.collection?.some((row) => row.outcome === "rate-limited")) return "rate-limited";
  if (result.collection?.some((row) => row.reason === "access-required")) return "access-required";
  if (!stopProvider.test(result.outcome ?? "")) return;
  if (
    /^application-/.test(result.blockedNavigation?.reason ?? "") &&
    /navigation left|navigation budget/i.test(result.outcome)
  )
    return "browser-navigation-guard";
  return "provider-restriction";
}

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
      workers: { type: "string" },
    },
  });
  const service = command === "serve";
  const active = service || command === "start" || command === "once";
  const operational = active && command !== "once";
  const max = Number(values.max ?? 2);
  if (active && (!values.live || (command === "once" && (!Number.isInteger(max) || max < 1 || max > 10))))
    throw new Error("Live execution requires --live. A bounded run accepts --max 1 through 10.");
  if (
    (values.window || values.nights) &&
    (command !== "once" || !/^\d{4}-\d{2}-\d{2}$/.test(values.window ?? "") || !Number.isInteger(Number(values.nights)))
  )
    throw new Error("A pilot window requires once --window YYYY-MM-DD --nights N.");
  const pilotWidth = values.workers === undefined ? undefined : Number(values.workers);
  if (
    pilotWidth !== undefined &&
    (command !== "once" ||
      values.watch?.length !== 1 ||
      !values.window ||
      !Number.isInteger(pilotWidth) ||
      pilotWidth < 1 ||
      pilotWidth > 5 ||
      max !== pilotWidth)
  )
    throw new Error("A concurrent pilot requires once, one watch, one window and matching --max and --workers (1–5).");
  if (!statSync(file).isFile()) throw new Error("Select an existing Fare Atlas database.");
  const store = new FlightStore(file);
  const state = new SchedulerState(file);
  const host = new BrowserHost();
  const browsers = new Map();
  let currentRoute;
  const closeRoutes = async () => {
    await Promise.all([...browsers.values()].map((worker) => worker.endRoute()));
    browsers.clear();
    currentRoute = undefined;
  };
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
      const next = state.work(watches(), now)[0];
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
      state.work(watches(), now).map((work) => {
        if (!values.window) return work;
        const cycle = new Date(now).toISOString().slice(0, 10);
        const calendar = windows(work.watch, cycle);
        const index = calendar.findIndex(
          (request) => request.departure.from === values.window && request.nights === Number(values.nights),
        );
        return { ...work, cycle, index, request: calendar[index] };
      });
    if (values.window && !plans(Date.now()).every((work) => work.request))
      throw new Error("The selected date and duration must match a planned window for each pilot watch.");
    const advance = (work, repeat) => {
      const dueAtMs = state.advance(work, Date.now(), repeat, operational);
      if (dueAtMs)
        console.log(
          JSON.stringify({ event: "destination-sweep-finished", watchId: work.watch.id, cycle: work.cycle, dueAtMs }),
        );
    };
    let lastReportedMode;
    let attempted = 0;
    let providerFailures = 0;
    const execute = async (work, id, now, interval, browser, slot, limits) => {
      let result;
      try {
        const { jobId } = store.watches.queuePassiveWindow(work.watch.id, work.request, provider, now, work.cycle);
        const job = store.watches.job(jobId);
        result = { jobId, sent: 0 };
        Object.assign(
          result,
          job.status === "done"
            ? { status: "cached", outcome: job.outcome }
            : await browser.run(file, work.watch, work.request, limits.reuseRouteSessions, slot, id),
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
        await browser.endRoute();
      }
      const suspension = calendarSuspension(result);
      const classification = result.collection?.findLast((row) => row.reason)?.reason;
      if (suspension)
        result.failure = suspension === "provider-restriction" ? (classification ?? suspension) : suspension;
      if (classification || !["cached", "complete"].includes(result.status)) {
        result.failure ??= classification ?? (result.sent ? "incomplete-calendar" : "browser-did-not-collect");
        if (result.jobId) store.watches.notePassiveFailure(result.jobId, result.failure);
      }
      if (result.sent === 0 && result.status === "stopped") await browser.endRoute();
      if (result.failure === "provider-error") providerFailures++;
      else if (result.sent) providerFailures = 0;
      result.elapsedMs = Date.now() - now;
      result.metered = result.status !== "failed";
      state.pace(Date.now() + interval);
      state.finish(id, result, values.window ? undefined : work);
      console.log(JSON.stringify({ watchId: work.watch.id, request: work.request, ...result }));
      if (providerFailures >= 2 || suspension) {
        if (state.mode() === "running") state.control("paused");
        console.log(
          JSON.stringify({
            status: "paused",
            outcome: providerFailures >= 2 ? "repeated-provider-errors" : suspension,
          }),
        );
        return { result, blocked: true };
      }

      return { result, blocked: false };
    };

    while (!interrupted && (service || (state.mode() === "running" && (command === "start" || attempted < max)))) {
      const mode = state.mode();
      if (service && mode !== lastReportedMode) {
        console.log(JSON.stringify({ event: "scheduler-mode", mode, limits: state.limits() }));
        lastReportedMode = mode;
      }
      if (mode !== "running") {
        await closeRoutes();
        await host.close();
        providerFailures = 0;
        await sleep(2000);
        continue;
      }
      const now = Date.now();
      const plan = plans(now).filter(({ watch }) => !seen.has(watch.id));
      const limits = state.limits();
      const work =
        (currentRoute &&
          plan.find((item) => item.next <= now && item.request && routeKey(item.request) === currentRoute)) ||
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
        state.lastAttemptEnd() + limits.minimumGapMs,
        (timing.lastCheckedAtMs ?? 0) + work.watch.minIntervalMs,
      );
      if (next > now) {
        if (command === "once" && work.next > now) break;
        await sleep(Math.min(next - now, 2000));
        continue;
      }
      if (!work.request) {
        advance(work, false);
        continue;
      }
      const key = routeKey(work.request);
      if (currentRoute !== key) await closeRoutes();
      currentRoute = key;
      const width = command === "once" ? (pilotWidth ?? 1) : limits.workerCount;
      while (browsers.size > width) {
        const [slot, idle] = browsers.entries().next().value;
        await idle.endRoute();
        browsers.delete(slot);
      }
      const candidates = [work];
      if (width > 1 && work.request.nights >= 10 && work.request.nights <= 14) {
        const rest = windows(work.watch, work.cycle);
        const used = new Set([work.request.nights]);
        const recorded = state.completedWindows(work.watch.id, work.cycle);
        for (let index = work.index + 1; index < rest.length && candidates.length < width; index++) {
          const request = rest[index];
          if (pilotWidth && request.departure.from !== work.request.departure.from) break;
          if (request.nights < 10 || request.nights > 14 || used.has(request.nights)) break;
          if (request.departure.through < work.request.departure.from) break;
          if (request.departure.from < work.request.departure.from)
            request.departure.from = work.request.departure.from;
          if (recorded(request, index)) break;
          used.add(request.nights);
          candidates.push({ ...work, request, index, tried: 0 });
        }
      }

      const providerLease = await store.claimProvider(provider);
      if (!providerLease) {
        await sleep(2000);
        continue;
      }
      const tasks = [];
      const permits = new Permits(width);
      try {
        for (const picked of candidates) {
          const held = () => (store.providerTiming(provider).cooldownUntilMs ?? 0) > Date.now();
          let current = state.limits();
          while (!interrupted && state.mode() === "running" && !held()) {
            current = state.limits();
            if (tasks.length >= (pilotWidth ?? current.workerCount)) break;
            const timing = store.providerTiming(provider);
            const delay =
              Math.max(
                state.nextAt(),
                state.lastAttemptEnd() + current.minimumGapMs,
                (timing.lastCheckedAtMs ?? 0) + picked.watch.minIntervalMs,
              ) - Date.now();
            if (delay <= 0) break;
            await sleep(Math.min(delay, 2000));
          }
          if (
            interrupted ||
            state.mode() !== "running" ||
            held() ||
            tasks.length >= (pilotWidth ?? current.workerCount)
          )
            break;
          const started = Date.now();
          const slot = picked.request.nights;
          const id = state.begin(picked, started, current.minimumGapMs, slot, current);
          if (!id) break;
          const browserSlot = width === 1 ? "serial" : slot;
          if (!browsers.has(browserSlot)) {
            if (browsers.size >= width) {
              const nextSlots = new Set(candidates.map((item) => item.request.nights));
              const idle = [...browsers.keys()].find((key) => !nextSlots.has(key));
              if (idle !== undefined) {
                await browsers.get(idle).endRoute();
                browsers.delete(idle);
              }
            }
            browsers.set(browserSlot, new BrowserRun(host));
          }
          const browser = browsers.get(browserSlot);
          if (!current.reuseRouteSessions || !browser.validRoute(started)) await browser.endRoute();
          attempted++;
          if (command === "once") seen.add(picked.watch.id);
          const free = permits.take();
          if (!free) throw new Error("Calendar worker capacity exceeded.");
          tasks.push({
            picked,
            result: execute(picked, id, started, current.minimumGapMs, browser, slot, current).finally(free),
          });
        }
        let ordered = true;
        for (const task of tasks) {
          const { result, blocked } = await task.result;
          if (!ordered || blocked) {
            ordered = false;
            continue;
          }
          if (!values.window) {
            const repeat =
              !["cached", "complete"].includes(result.status) &&
              task.picked.tried < 2 &&
              !result.collection?.some((row) => ["provider-error", "unsupported-request"].includes(row.reason));
            advance(task.picked, repeat);
            if (repeat) ordered = false;
          }
        }
        if (!service && state.mode() !== "running") break;
      } finally {
        await Promise.allSettled(tasks.map((task) => task.result));
        providerLease();
      }
    }
  } finally {
    if (release) {
      clearInterval(heartbeat);
      if (service) state.heartbeat(0);
      else if (state.mode() === "running") state.control("stopped");
      await closeRoutes();
      await host.close();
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
