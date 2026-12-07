import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "playwright-core";
import { BrowserHost } from "../examples/calendar-scheduler-browser.mjs";
import { calendarFromBody } from "../examples/passive-calendar.mjs";
import { browserChoice } from "../src/browser.ts";
import { FlightStore } from "../src/flights/storage.ts";

function chromiumRss(pid) {
  const processes = readdirSync("/proc").flatMap((id) => {
    if (!/^\d+$/.test(id)) return [];
    try {
      const status = readFileSync(`/proc/${id}/status`, "utf8");
      return [
        {
          id: Number(id),
          parent: Number(/^PPid:\s+(\d+)/m.exec(status)?.[1]),
          rss: Number(/^VmRSS:\s+(\d+)/m.exec(status)?.[1] ?? 0),
        },
      ];
    } catch {
      return [];
    }
  });
  const sum = (parent) =>
    processes.filter((p) => p.parent === parent).reduce((rss, child) => rss + child.rss + sum(child.id), 0);
  return Math.round((sum(pid) + (processes.find((p) => p.id === pid)?.rss ?? 0)) / 1024);
}

test("one Chromium supports 1, 2 and 5 isolated calendar collectors under one pacer", { timeout: 30000 }, async (t) => {
  if (!process.env.DISPLAY || !browserChoice() || process.getuid?.() === 0)
    return t.skip("Requires sandboxed Chromium, a non-root user, and Xvfb.");
  const arrivals = [];
  let documents = 0;
  let inFlight = 0;
  let peakInFlight = 0;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname !== "/calendar") {
      if (url.pathname === "/") documents++;
      res.end("<!doctype html><title>Local calendar</title>");
      return;
    }
    const nights = Number(url.searchParams.get("nights"));
    const job = Number(url.searchParams.get("job"));
    arrivals.push({ at: performance.now(), nights, job });
    peakInFlight = Math.max(peakInFlight, ++inFlight);
    await sleep(350);
    inFlight--;
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify([
        ["wrb.fr", null, JSON.stringify([null, [["2027-02-01", `2027-02-${nights + 1}`, [[null, 500 + job]]]]])],
      ]),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  for (const width of [1, 2, 5]) {
    const host = new BrowserHost();
    let browser;
    let peak = 0;
    let meter;
    const start = performance.now();
    const offset = arrivals.length;
    peakInFlight = 0;
    documents = 0;
    try {
      await host.open();
      meter = setInterval(() => {
        peak = Math.max(peak, chromiumRss(host.chrome.pid));
      }, 100);
      const targets = await Promise.all(Array.from({ length: width }, () => host.newTab()));
      browser = await chromium.connectOverCDP(host.endpoint, { noDefaults: true });
      const tabs = await Promise.all(
        targets.map(async (target) => {
          const page = browser
            .contexts()[0]
            .pages()
            .find((item) => item.url() === target.url);
          assert.ok(page);
          const capture = await page.context().newCDPSession(page);
          assert.equal((await capture.send("Target.getTargetInfo")).targetInfo.targetId, target.targetId);
          await capture.send("Network.enable");
          await page.goto(origin);
          return { page, capture, target };
        }),
      );
      let cursor = 0;
      let admission = Promise.resolve();
      const send = () => {
        const current = admission;
        admission = current.then(() => sleep(40));
        return current;
      };
      const prices = await Promise.all(
        tabs.map(async ({ page, capture }, slot) => {
          const result = [];
          while (cursor < 10) {
            const job = cursor++;
            const nights = width === 5 ? 10 + slot : 10 + (job % 5);
            const url = `${origin}/calendar?nights=${nights}&job=${job}`;
            await send();
            const response = new Promise((resolve) => {
              const onRequest = (event) => {
                if (event.request.url !== url) return;
                capture.off("Network.requestWillBeSent", onRequest);
                const done = (reported) => {
                  if (event.requestId !== reported.requestId) return;
                  capture.off("Network.loadingFinished", done);
                  resolve(reported.requestId);
                };
                capture.on("Network.loadingFinished", done);
              };
              capture.on("Network.requestWillBeSent", onRequest);
            });
            await page.evaluate(async (link) => {
              await (await fetch(link)).text();
            }, url);
            const { body, base64Encoded } = await capture.send("Network.getResponseBody", {
              requestId: await response,
            });
            const quote = calendarFromBody(
              {
                origin: "OKC",
                destination: "KEF",
                currency: "USD",
                cabin: "economy",
                adults: 1,
                mode: "fixed-duration",
                nights,
                departure: { from: "2027-02-01", through: "2027-02-01" },
              },
              base64Encoded ? Buffer.from(body, "base64").toString("utf8") : body,
              Date.now(),
            )?.response.quotes[0];
            assert.equal(quote?.indicativeFareMinor, (500 + job) * 100);
            result.push(quote);
          }
          return result;
        }),
      );
      assert.equal(prices.flat().length, 10);
      assert.equal(arrivals.length - offset, 10);
      assert.equal(peakInFlight, width);
      assert.equal(documents, width);
      await host.closeTab(tabs[0].target.targetId);
      assert.ok(host.chrome.alive());
      for (const tab of tabs.slice(1)) assert.equal(tab.page.isClosed(), false);
      t.diagnostic(
        JSON.stringify({
          workers: width,
          peakInFlight,
          requests: arrivals.length - offset,
          documents,
          readable: prices.flat().length,
          elapsedMs: Math.round(performance.now() - start),
          peakChromiumRssMiB: peak,
        }),
      );
    } finally {
      clearInterval(meter);
      await browser?.close();
      await host.close();
    }
  }
});

test("five actual passive collectors can attach independently to one Chromium", { timeout: 25000 }, async (t) => {
  if (!process.env.DISPLAY || !browserChoice() || process.getuid?.() === 0)
    return t.skip("Requires sandboxed Chromium, a non-root user, and Xvfb.");
  const dir = mkdtempSync(join(tmpdir(), "calendar-collector-tabs-"));
  const db = join(dir, "fare-atlas.sqlite");
  new FlightStore(db).close();
  const host = new BrowserHost();
  const children = [];
  try {
    await host.open();
    const targets = await Promise.all(Array.from({ length: 5 }, () => host.newTab()));
    const ready = await Promise.all(
      targets.map(
        ({ targetId }) =>
          new Promise((resolve, reject) => {
            const child = spawn(process.execPath, ["--import", "tsx", "examples/passive-calendar.mjs", db, "USD"], {
              env: { ...process.env, API_ANYTHING_CDP: host.endpoint, FARE_ATLAS_WORKER_TARGET: targetId },
              stdio: ["ignore", "pipe", "ignore"],
            });
            children.push(child);
            let output = "";
            const timer = setTimeout(() => reject(new Error("Collector did not attach")), 10000);
            child.on("exit", (code) => {
              clearTimeout(timer);
              reject(new Error(`Collector exited ${code}`));
            });
            child.stdout.on("data", (chunk) => {
              output += chunk;
              if (output.includes("collector ready")) {
                clearTimeout(timer);
                resolve(true);
              }
            });
          }),
      ),
    );
    assert.deepEqual(ready, [true, true, true, true, true]);
  } finally {
    await Promise.all(
      children.map(async (child) => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const closed = once(child, "exit");
        child.kill("SIGTERM");
        await closed;
      }),
    );
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an interrupted local response and a killed Chromium can recover", { timeout: 20000 }, async (t) => {
  if (!process.env.DISPLAY || !browserChoice() || process.getuid?.() === 0)
    return t.skip("Requires sandboxed Chromium, a non-root user, and Xvfb.");
  const server = createServer((request, response) => {
    if (request.url === "/interrupt") request.socket.destroy();
    else response.end("local recovery");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  const host = new BrowserHost();
  let connection;
  try {
    await host.open();
    connection = await chromium.connectOverCDP(host.endpoint, { noDefaults: true });
    const page = connection.contexts()[0].pages()[0];
    await page.goto(origin);
    assert.equal(
      await page.evaluate(() =>
        fetch("/interrupt").then(
          () => false,
          () => true,
        ),
      ),
      true,
    );
    assert.equal(await page.evaluate(() => fetch("/ok").then((response) => response.text())), "local recovery");
    const exited = host.chrome.finished;
    const priorPid = host.chrome.pid;
    process.kill(priorPid, "SIGKILL");
    await exited;
    await connection.close();
    assert.equal(await host.open(), true);
    assert.notEqual(host.chrome.pid, priorPid);
    connection = await chromium.connectOverCDP(host.endpoint, { noDefaults: true });
    assert.equal(await (await connection.contexts()[0].pages()[0].goto(origin)).text(), "local recovery");
  } finally {
    await connection?.close();
    await host.close();
  }
});
