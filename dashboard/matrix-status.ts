import type { DatabaseSync } from "node:sqlite";
import { matrixLimits, windowKey } from "./matrix-collect.js";
import { matrixSchedule, rotationOrder } from "./matrix-monitor.js";
import { routeStatus } from "./matrix-routes.js";
import { routeProfile } from "./matrix-safety.js";

const dayMs = 86_400_000;
type Schedule = ReturnType<typeof matrixSchedule>;

// Estimate one cycle per eligible destination, respecting the rolling ledger rather than a midnight reset.
function forecast(db: DatabaseSync, at: number, { info, candidates }: Schedule, withChecks: boolean) {
  const slots = db
    .prepare("SELECT started_ms FROM matrix_attempts WHERE started_ms>? ORDER BY started_ms DESC LIMIT ?")
    .all(at - dayMs, info.limit)
    .map((row) => Number(row.started_ms) + dayMs)
    .reverse();
  while (slots.length < info.limit) slots.unshift(at);
  const { gap } = matrixLimits(db, 0);
  const checked = db.prepare(`SELECT count(*) n FROM calendar_watch_jobs
   WHERE watch_id=? AND sweep=? AND kind='verification' AND source='live' AND status NOT IN ('queued','running')`);
  const saved = db.prepare("SELECT 1 FROM matrix_windows WHERE request=?");
  const queue = candidates.map((c) => ({
    ...c,
    remainingChecks: withChecks
      ? Math.max(0, c.watch.maxComparisons - Number(checked.get(c.watch.id, c.anchor)?.n))
      : 0,
    resume: !!(c.active && saved.get(windowKey(c.anchor, c.windows[c.cursor]))),
  }));
  const finishes = new Map<string, number>();
  let time = Math.max(at, info.cooldownAt);
  while (queue.length) {
    time = Math.max(time, slots[0], Math.min(...queue.map((item) => item.due)));
    queue.sort(rotationOrder(time));
    const item = queue[0];
    const checks = Math.min(item.remainingChecks, 5);
    const spacing = Math.max(gap, item.watch.minIntervalMs);
    const attempts = Number(!item.resume) + checks;
    for (let i = 0; i < attempts; i++) {
      time = Math.max(time, slots.shift()!);
      slots.push(time + dayMs);
      // Approximate child runtime. Pacing starts after the response.
      time += 30000 + spacing;
    }
    item.active = false;
    item.resume = false;
    item.remainingChecks -= checks;
    item.last = attempts ? time - spacing : time;
    item.due = item.last + (item.watch.maxCalendarSearches < 25 ? dayMs : 0);
    if (++item.cursor === item.windows.length) {
      finishes.set(item.watch.id, item.last);
      queue.shift();
    }
  }
  return finishes;
}

export function matrixStatus(db: DatabaseSync, at: number) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='matrix_monitor_control'").get())
    return null;
  if (routeProfile(db)) return routeStatus(db, at);
  const schedule = matrixSchedule(db, at);
  const { info, candidates } = schedule;
  const discovery = forecast(db, at, schedule, false);
  const verification = forecast(db, at, schedule, true);
  const last = db
    .prepare(`SELECT json_extract(request,'$.destination') destination,
   json_extract(request,'$.adults') adults,max(checked_ms) refreshed, priced, expected
   FROM matrix_windows WHERE priced>0 AND json_extract(request,'$.origin')='OKC'
   AND json_extract(request,'$.currency')='USD' AND json_extract(request,'$.cabin')='economy'
   AND (json_extract(request,'$.adults')=1 OR json_extract(request,'$.basis')='per-person')
   GROUP BY 1,2`)
    .all();
  const destinations = candidates.map(({ watch, row, windows, cursor, active, due }) => {
    const complete = row?.cursor === -1 && due > at;
    const latest = last.find((r) => r.destination === watch.destination && r.adults === watch.adults);
    return {
      id: watch.id,
      destination: watch.destination,
      adults: watch.adults,
      lastRefreshMs: latest ? Number(latest.refreshed) : null,
      priced: latest ? Number(latest.priced) : null,
      expected: latest ? Number(latest.expected) : null,
      completed: complete ? windows.length : cursor,
      batches: windows.length,
      status: active ? "in-progress" : complete ? "cycle-complete" : due > at ? "waiting" : "due",
      dueMs: due,
      calendarEtaMs: discovery.get(watch.id),
      verificationEtaMs: verification.get(watch.id),
    };
  });
  return {
    ...info,
    destinations,
    calendarEtaMs: destinations.length ? Math.max(...discovery.values()) : null,
    verificationEtaMs: destinations.length ? Math.max(...verification.values()) : null,
  };
}
