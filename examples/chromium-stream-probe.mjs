import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { chromium } from "playwright-core";

const [, , executablePath, repetitions = "6"] = process.argv;
const count = Number(repetitions);
if (!executablePath || !Number.isInteger(count) || count < 1 || count > 36)
  throw new Error("Usage: node examples/chromium-stream-probe.mjs CHROME [1–36 repetitions]");

let stream;
const server = createServer((request, response) => {
  if (request.url === "/stream") {
    response.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    response.write('{"ok":');
    stream = response;
  } else response.end("<!doctype html><title>Loopback streaming probe</title>");
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const base = `http://127.0.0.1:${server.address().port}`;
const outcomes = [];
let browser;
try {
  browser = await chromium.launch({
    executablePath,
    headless: !process.env.DISPLAY,
    args: ["--disable-background-networking"],
  });
  for (let i = 0; i < count; i++) {
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await page.goto(base);
      const cdp = await context.newCDPSession(page);
      await cdp.send("Network.enable");
      let requestId;
      let terminal;
      cdp.on("Network.requestWillBeSent", (event) => {
        if (event.request.url === `${base}/stream`) requestId = event.requestId;
      });
      cdp.on("Network.loadingFinished", (event) => {
        if (event.requestId === requestId) terminal = "finished";
      });
      cdp.on("Network.loadingFailed", (event) => {
        if (event.requestId === requestId) terminal = event.errorText;
      });
      const observed = page.waitForResponse(`${base}/stream`, { timeout: 5000 });
      await page.evaluate(() => {
        window.byteCount = 0;
        window.contents = (async () => {
          const reply = await fetch("/stream", { cache: "no-store" });
          const reader = reply.body.getReader();
          const chunks = [];
          while (true) {
            const part = await reader.read();
            if (part.done) return await new Blob(chunks).text();
            chunks.push(part.value);
            window.byteCount += part.value.length;
          }
        })();
      });
      const reply = await observed;
      await page.waitForFunction(() => window.byteCount === 6, null, { timeout: 5000 });
      stream.write("true}");
      await page.waitForFunction(() => window.byteCount === 11, null, { timeout: 5000 });
      stream.end();
      assert.equal(await page.evaluate(() => window.contents), '{"ok":true}');
      const readable = (await reply.text().catch(() => null)) === '{"ok":true}';
      outcomes.push({ terminal, readable });
    } finally {
      stream?.destroy();
      await context.close();
    }
  }
  console.log(
    JSON.stringify({
      version: browser.version(),
      repetitions: count,
      finished: outcomes.filter((row) => row.terminal === "finished").length,
      aborted: outcomes.filter((row) => row.terminal === "net::ERR_ABORTED").length,
      readable: outcomes.filter((row) => row.readable).length,
    }),
  );
} finally {
  await browser?.close();
  server.close();
}
