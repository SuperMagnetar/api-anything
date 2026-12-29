import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { z } from "zod";
import {
  type CalendarProvider,
  calendarRequestSchema,
  calendarWatchSchema,
  manualCalendarPlan,
  runManualCalendarSearch,
  runManualCalendarSweep,
  watchWorkload,
} from "../src/flights/index.js";
import { simulate } from "./demo.js";
import { airportSchema, dateSchema, day, duration, watchIdSchema } from "./model.js";
import type { DashboardState } from "./state.js";

const staticFiles = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/style.css", ["style.css", "text/css; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/charts.js", ["charts.js", "text/javascript; charset=utf-8"]],
  ["/forms.js", ["forms.js", "text/javascript; charset=utf-8"]],
]);
const manualSchema = z.object({
  watchId: watchIdSchema,
  window: calendarRequestSchema,
  range: z
    .object({ from: dateSchema, through: dateSchema })
    .refine(({ from, through }) => from <= through, "Range must be ordered.")
    .optional(),
});
const sweepSchema = z.object({ watchId: watchIdSchema, maxJobs: z.number().int().min(1).max(32) });
const enabledSchema = z.object({ watchId: watchIdSchema, enabled: z.boolean() });
const archiveSchema = z.object({ watchId: watchIdSchema, archived: z.boolean() });
const selectionSchema = z
  .object({ departureDate: dateSchema, returnDate: dateSchema })
  .refine((d) => duration(d.departureDate, d.returnDate) >= 0, "Return must follow departure.");

class RequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function body(request: IncomingMessage): Promise<unknown> {
  if (request.headers["content-type"]?.split(";")[0]?.trim() !== "application/json")
    throw new RequestError(415, "Expected JSON.");
  const parts: Buffer[] = [];
  let total = 0;
  for await (const part of request.iterator({ destroyOnReturn: false })) {
    const chunk = Buffer.from(part);
    total += chunk.byteLength;
    if (total > 32_768) {
      request.resume();
      throw new RequestError(413, "Request is too large.");
    }
    parts.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString("utf8"));
  } catch {
    throw new RequestError(400, "Invalid JSON.");
  }
}

function json(response: ServerResponse, data: unknown, status = 200) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(data));
}

export function dashboardServer(state: DashboardState, calendarProvider?: CalendarProvider) {
  const native =
    calendarProvider?.maxWindowDays !== undefined &&
    (calendarProvider.source === "synthetic" || calendarProvider.source === "captured");
  const manualProvider = state.demo && !native ? undefined : calendarProvider;
  let running = false;
  const server = createServer(async (request, response) => {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; style-src 'self' 'unsafe-inline'",
    );
    try {
      const address = server.address();
      const host = request.headers.host;
      if (
        !address ||
        typeof address === "string" ||
        !host ||
        ![`127.0.0.1:${address.port}`, `localhost:${address.port}`].includes(host)
      )
        throw new RequestError(403, "Use the local dashboard address.");
      const origin = request.headers.origin;
      if ((origin !== undefined && origin !== `http://${host}`) || request.headers["sec-fetch-site"] === "cross-site")
        throw new RequestError(403, "Cross-origin requests are disabled.");
      const url = new URL(request.url ?? "/", `http://${host}`);
      if (url.host !== host) throw new RequestError(403, "Use the local dashboard address.");

      if (request.method === "GET") {
        const asset = staticFiles.get(url.pathname);
        if (asset) {
          const [path, contentType] = asset;
          response.writeHead(200, { "content-type": contentType });
          response.end(readFileSync(new URL(`./public/${path}`, import.meta.url)));
          return;
        }
        if (url.pathname === "/api/matrix-alerts") {
          json(response, state.summaries());
          return;
        }
        if (url.pathname === "/api/state") {
          const watch = watchIdSchema.optional().parse(url.searchParams.get("watch") ?? undefined);
          const from = dateSchema.optional().parse(url.searchParams.get("from") ?? undefined);
          const departureDate = url.searchParams.get("departure");
          const returnDate = url.searchParams.get("return");
          const selected =
            departureDate || returnDate ? selectionSchema.parse({ departureDate, returnDate }) : undefined;
          const snapshot = state.snapshot(
            watch,
            from,
            selected,
            airportSchema.optional().parse(url.searchParams.get("origin") ?? undefined),
          );
          if (native && snapshot.watch && snapshot.workload)
            snapshot.workload = watchWorkload(snapshot.watch, snapshot.today, manualProvider?.maxWindowDays);
          json(response, {
            ...snapshot,
            manualCalendarAvailable: !!manualProvider,
            ...(native ? { manualCalendarSource: manualProvider?.source } : {}),
          });
          return;
        }
      }

      if (request.method === "POST") {
        switch (url.pathname) {
          case "/api/scheduler/limits":
            if (!state.scheduler().controls) throw new RequestError(403, "Scheduler controls are disabled.");
            json(response, state.setMonitoringLimits(await body(request)));
            return;
          case "/api/scheduler": {
            if (!state.scheduler().controls) throw new RequestError(403, "Scheduler controls are disabled.");
            const { mode } = z.object({ mode: z.enum(["running", "paused", "stopped"]) }).parse(await body(request));
            const scheduler = state.scheduler();
            if (mode === "running" && !scheduler.serviceOnline)
              throw new RequestError(409, "The scheduler service is offline.");
            if (mode === "running" && (scheduler.cooldownUntilMs ?? 0) > state.clock())
              throw new RequestError(409, "The provider cooldown is active.");
            if (mode === "running" && scheduler.mode === "running") {
              json(response, scheduler);
              return;
            }
            json(response, state.setSchedulerMode(mode));
            return;
          }
          case "/api/watch":
            json(response, state.saveWatch(await body(request)));
            return;
          case "/api/estimate": {
            const watch = calendarWatchSchema.parse(await body(request));
            json(response, watchWorkload(watch, day(state.clock())));
            return;
          }
          case "/api/watch/import":
            json(response, state.importWatches(await body(request)));
            return;
          case "/api/watch/enabled": {
            const { watchId, enabled } = enabledSchema.parse(await body(request));
            if (!state.store.watches.setEnabled(watchId, enabled)) throw new RequestError(404, "Watch not found.");
            json(response, { enabled });
            return;
          }
          case "/api/archive": {
            const { watchId, archived } = archiveSchema.parse(await body(request));
            if (!state.archive(watchId, archived)) throw new RequestError(404, "Watch not found.");
            json(response, { archived });
            return;
          }
          case "/api/cost":
            json(response, state.saveCost(await body(request)));
            return;
          case "/api/notifications":
            json(response, state.saveNotifications(await body(request)));
            return;
          case "/api/calendar/search": {
            if (!manualProvider)
              throw new RequestError(403, "An authorized manual calendar provider is not configured.");
            const { watchId, window, range } = manualSchema.parse(await body(request));
            const watch = state.watches().find((row) => row.id === watchId && row.enabled && !row.archived);
            if (!watch) throw new RequestError(404, "Active watch not found.");
            const requested = JSON.stringify(window);
            const today = day(state.clock());
            const windows = watchWorkload(watch, today, manualProvider.maxWindowDays).requests;
            if (!windows.some((item) => JSON.stringify(calendarRequestSchema.parse(item)) === requested))
              throw new RequestError(400, "Choose a window from the current watch workload.");
            if (native) {
              const plan = manualCalendarPlan(
                watch,
                today,
                window,
                manualProvider.maxWindowDays,
                range ?? (window.mode === "fixed-duration" ? window.departure : window.returning),
              );
              if (!plan) throw new RequestError(400, "Choose dates within the watch horizon and duration.");
              const run = await runManualCalendarSweep(
                state.store,
                manualProvider,
                watch,
                plan,
                AbortSignal.timeout(15_000),
              );
              const reason = run.attempts.at(-1)?.observation.response;
              json(response, {
                stopped: run.stopped,
                cooldownUntilMs: run.cooldownUntilMs,
                windows: run.attempts.length,
                cached: run.attempts.filter((attempt) => attempt.cached).length,
                source: manualProvider.source,
                comparisonsQueued: run.comparisonsQueued,
                partial: run.attempts.filter(({ observation }) => observation.response.status === "partial").length,
                quoteCount: run.attempts.reduce(
                  (count, { observation }) =>
                    count + ("quotes" in observation.response ? observation.response.quotes.length : 0),
                  0,
                ),
                status: reason?.status,
                reason: reason && "reason" in reason ? reason.reason : undefined,
              });
              return;
            }
            if (range) throw new RequestError(400, "Choose a single calendar window.");
            const run = await runManualCalendarSearch(
              state.store,
              manualProvider,
              watch,
              window,
              AbortSignal.timeout(15_000),
            );
            const observation = run.attempts[0]?.observation;
            json(response, {
              stopped: run.stopped,
              cooldownUntilMs: run.cooldownUntilMs,
              status: observation?.response.status,
              reason: observation && "reason" in observation.response ? observation.response.reason : undefined,
              quoteCount: observation && "quotes" in observation.response ? observation.response.quotes.length : 0,
            });
            return;
          }
          case "/api/simulate": {
            if (!state.demo) throw new RequestError(403, "Simulation is available in demo mode.");
            const { watchId, maxJobs } = sweepSchema.parse(await body(request));
            const watch = state.watches().find((row) => row.id === watchId && !row.archived && row.enabled);
            if (!watch) throw new RequestError(404, "Active watch not found.");
            if (running) throw new RequestError(409, "A demo sweep is already running.");
            running = true;
            try {
              const queued = state.store.watches.enqueue(day(state.clock()), watch.id);
              json(response, {
                queued,
                ...(await simulate(state.store, watch.id, maxJobs, AbortSignal.timeout(15_000))),
              });
            } finally {
              running = false;
            }
            return;
          }
        }
      }
      throw new RequestError(404, "Page not found.");
    } catch (error) {
      if (error instanceof RequestError) json(response, { error: error.message }, error.status);
      else if (error instanceof z.ZodError)
        json(
          response,
          {
            error: error.issues
              .map((issue) => [issue.path.join("."), issue.message].filter(Boolean).join(" · "))
              .join(". "),
          },
          400,
        );
      else json(response, { error: "The dashboard could not read or update the local database." }, 500);
    }
  });
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  return server;
}
