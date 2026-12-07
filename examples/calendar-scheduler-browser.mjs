import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { browserChoice } from "../src/browser.ts";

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
    pid: child.pid,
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

export class BrowserHost {
  async open() {
    if (this.pending) {
      await this.pending;
      return false;
    }
    this.pending = this.start();
    try {
      return await this.pending;
    } finally {
      this.pending = undefined;
    }
  }

  async start() {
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

  async devtools(action) {
    const browser = await chromium.connectOverCDP(this.endpoint, { noDefaults: true, timeout: 5000 });
    try {
      const cdp = await browser.newBrowserCDPSession();
      return await action(cdp);
    } finally {
      await browser.close();
    }
  }

  async newTab() {
    const url = `about:blank#fare-atlas-${randomUUID()}`;
    const { targetId } = await this.devtools((cdp) => cdp.send("Target.createTarget", { url, background: true }));
    return { url, targetId };
  }

  async closeTab(targetId) {
    if (targetId && this.chrome?.alive()) {
      await this.devtools(async (cdp) => {
        const { targetInfos } = await cdp.send("Target.getTargets");
        if (targetInfos.some((item) => item.targetId === targetId)) {
          try {
            await cdp.send("Target.closeTarget", { targetId });
          } catch (error) {
            const remaining = await cdp.send("Target.getTargets");
            if (remaining.targetInfos.some((item) => item.targetId === targetId)) throw error;
          }
        }
      }).catch(async () => {
        // A lost CDP connection can leave a page unguarded. Shut down this owned browser.
        await this.close();
      });
    }
  }

  async close() {
    await this.chrome?.close();
    if (this.dir) rmSync(this.dir, { recursive: true, force: true });
    this.endpoint = this.chrome = this.dir = undefined;
  }
}

export class BrowserRun {
  constructor(host) {
    this.host = host;
  }

  validRoute(now) {
    return (
      this.route?.ready &&
      this.host.chrome?.alive() &&
      this.route.driver.alive() &&
      this.route.collector.alive() &&
      now - this.route.started < 13 * 3_600_000
    );
  }

  compatible(request, now = Date.now()) {
    return this.route?.key === routeKey(request) && this.validRoute(now);
  }

  async run(file, watch, request, reuse, slot, attemptId) {
    const reusedTab = reuse && this.compatible(request);
    if (!reusedTab) await this.endRoute();
    const setup = Date.now();
    const browserStarted = await this.host.open();
    try {
      if (reusedTab) {
        this.route.driver.send({
          watchId: watch.id,
          attemptId,
          from: request.departure.from,
          through: request.departure.through,
          nights: request.nights,
        });
      } else {
        const tab = await this.host.newTab();
        this.route = { ...tab, key: routeKey(request), started: Date.now() };
        const env = {
          ...process.env,
          API_ANYTHING_CDP: this.host.endpoint,
          API_ANYTHING_CALENDAR_DOM: "1",
          FARE_ATLAS_WORKER_TARGET: tab.targetId,
          FARE_ATLAS_WORKER_URL: tab.url,
          FARE_ATLAS_WORKER_SLOT: String(slot),
          FARE_ATLAS_WORKER_ATTEMPT: String(attemptId),
        };
        const script = (name, args) =>
          processFor(
            process.execPath,
            ["--import", "tsx", fileURLToPath(new URL(name, import.meta.url)), ...args],
            env,
          );
        const collector = script("./passive-calendar.mjs", [file, "USD"]);
        this.route.collector = collector;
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
            const { outcome, status, protocol, transport, reason, runId, covered, prices, elapsedMs, rpcCode } =
              JSON.parse(line);
            return outcome
              ? [{ outcome, status, protocol, transport, reason, runId, covered, prices, elapsedMs, rpcCode }]
              : [];
          } catch {
            return [];
          }
        });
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
      await this.endRoute();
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
      if (route.driver.alive()) await this.host.closeTab(route.targetId);
      await route.driver.close();
    }
    await this.host.closeTab(route.targetId);
    await route.collector?.close();
  }
}
