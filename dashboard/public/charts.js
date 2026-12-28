export const escape = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char],
  );
const dayMs = 86_400_000;
export const offset = (date, days) => new Date(Date.parse(date) + days * dayMs).toISOString().slice(0, 10);
export const money = (amount, currency, whole = true) => {
  if (amount == null) return "—";
  const options = { style: "currency", currency };
  const minorDigits = new Intl.NumberFormat("en", options).resolvedOptions().maximumFractionDigits;
  return new Intl.NumberFormat("en", whole ? { ...options, maximumFractionDigits: 0 } : options).format(
    amount / 10 ** minorDigits,
  );
};
export const dateLabel = (date) =>
  new Intl.DateTimeFormat("en", { month: "short", day: "numeric", timeZone: "UTC" }).format(new Date(date));
export const tag = (value) => `<span class="tag ${escape(value)}">${escape(value.replaceAll("-", " "))}</span>`;
export const sourceLabel = (row) =>
  row.synthetic
    ? "synthetic"
    : row.source === "live"
      ? row.roundedUi
        ? "observed live · rounded UI"
        : "observed live"
      : row.source === "captured"
        ? "captured"
        : row.source;
export function labels(row, kind) {
  return `<span class="badges">${tag(kind)}${row.status === "partial" ? tag("partial") : ""}${
    row.stale ? tag("stale") : ""
  }${sourceLabel(row) ? tag(sourceLabel(row)) : ""}</span>`;
}

const heat = ["#2b6a52", "#285847", "#274f43", "#28474a", "#2c414f", "#364354"];
export const panel = (title, subtitle, contents, controls = "") =>
  `<section class="panel"><div class="panel-head"><div><h2>${title}</h2>${
    subtitle ? `<p>${subtitle}</p>` : ""
  }</div>${controls}</div>${contents}</section>`;
export const empty = (text) => `<p class="empty">${text}</p>`;

export function heatmap(state, navigation = false) {
  if (!state.watch) return panel("Fare calendar", "", empty("Add a destination watch to plot its fares."));
  const { watch, prices, from } = state;
  const rows = prices.cells;
  const best = new Map();
  const quality = (cell) =>
    Number(cell.source !== "live" && cell.source !== "captured") * 16 +
    Number(Boolean(cell.roundedUi)) * 8 +
    Number(cell.stale) * 4 +
    Number(cell.status === "partial") * 2 +
    Number(cell.synthetic);
  for (const row of rows) {
    const key = `${row.departureDate}/${row.nights}`;
    const current = best.get(key);
    if (!current || quality(row) < quality(current) || (quality(row) === quality(current) && row.fare < current.fare)) {
      best.set(key, row);
    }
  }
  const values = [...best.values()].map((row) => row.fare);
  const low = Math.min(...values);
  const high = Math.max(...values);
  const cols = Array.from({ length: 28 }, (_, i) => offset(from, i));
  const header = cols
    .map((date) => {
      const [month, d] = dateLabel(date).split(" ");
      return `<th scope="col"><small>${month}</small>${d}</th>`;
    })
    .join("");
  const controls = navigation
    ? `<div class="controls"><button data-window="-28">Previous</button><input id="start" type="date" aria-label="Calendar start date" value="${escape(from)}"><button data-window="28">Next</button></div>`
    : '<a class="button" href="#calendar">Full calendar</a>';
  const durations = [
    ...new Set([
      ...Array.from({ length: watch.maxNights - watch.minNights + 1 }, (_, index) => watch.minNights + index),
      ...rows.map((row) => row.nights),
    ]),
  ].sort((a, b) => a - b);
  const data = durations
    .map((nights) => {
      return `<tr><th scope="row">${nights}n</th>${cols
        .map((date) => {
          const cell = best.get(`${date}/${nights}`);
          if (!cell) return '<td><span class="cell" aria-label="No quote">·</span></td>';
          const tier = Math.round(((cell.fare - low) / Math.max(1, high - low)) * (heat.length - 1));
          const selected = prices.selection?.departureDate === date && prices.selection?.returnDate === cell.returnDate;
          const fare = money(cell.fare, watch.currency);
          const title = [
            dateLabel(date),
            `${nights} nights`,
            fare,
            cell.perPersonMinor == null
              ? "indicative"
              : `estimated group · ${money(cell.perPersonMinor, watch.currency, false)} per adult`,
            cell.status,
            sourceLabel(cell) ?? cell.provider,
            cell.stale ? "stale" : "",
          ]
            .filter(Boolean)
            .join(" · ");
          return `<td><button class="cell" style="--level:${heat[tier]};color:#f2f7f4" title="${escape(title)}"
        aria-label="${escape(title)}" aria-pressed="${selected}" data-pair="${date}/${escape(cell.returnDate)}"
        data-partial="${cell.status === "partial"}" data-stale="${cell.stale}" data-source="${escape(cell.source)}">${cell.perPersonMinor == null ? "" : "≈"}${escape(fare)}<small class="cell-source" aria-hidden="true">${cell.roundedUi ? "UI" : cell.source === "live" ? "LIVE" : cell.source === "captured" ? "CAP" : cell.synthetic ? "SIM" : "?"}</small></button></td>`;
        })
        .join("")}</tr>`;
    })
    .join("");
  const key = rows.length
    ? `<div class="legend">Lower fare ${heat
        .map((color) => `<span class="swatch" style="--level:${color}"></span>`)
        .join("")} Higher fare
    · LIVE: network · UI: rounded calendar price · CAP: imported capture · SIM: synthetic · ?: unverified · Dashed: partial · Faded: stale</div>`
    : empty("No observed prices in this window.");
  const table = `<div class="scroll heat-scroll" tabindex="0" aria-label="Fare calendar by trip length"><table class="heat"><thead><tr><th scope="col">Nights</th>${header}</tr></thead><tbody>${data}</tbody></table></div>`;
  return panel(
    "Fare calendar",
    `${rows.some((row) => row.perPersonMinor != null) ? "Estimated" : "Indicative"} ${escape(watch.currency)} group airfare · ${dateLabel(from)} to ${dateLabel(cols.at(-1))}`,
    (rows.length ? table : "") + key,
    controls,
  );
}

const palette = ["#76dcae", "#92b5f5", "#f1bf80", "#c9a4ec", "#ed9e9e", "#72d4d8"];
function seriesFor(history) {
  const series = new Map();
  for (const point of history) {
    const key = `${point.origin} → ${point.destination} ${point.kind} · ${point.synthetic ? "synthetic" : point.source ? `${point.provider} (${point.source})` : point.provider}${point.roundedUi ? " · rounded UI" : ""}${point.status === "partial" ? " · partial" : ""}`;
    if (!series.has(key)) series.set(key, []);
    series.get(key).push(point);
  }
  return series;
}

export function priceHistory(state) {
  const prices = state.prices;
  if (!prices?.history.length)
    return panel("Price history", "", empty("Select a priced calendar date to see its history."));
  const symbol = state.watch.currency;
  const series = seriesFor(prices.history);
  const keys = [...series.keys()]
    .map((label, i) => `<span class="key" style="--series:${palette[i % palette.length]}">${escape(label)}</span>`)
    .join("");
  const rows = prices.history
    .slice(-30)
    .reverse()
    .map(
      (p) => `<tr><td>${dateLabel(p.checkedAtMs)}</td>
    <td>${escape(p.origin)} ${labels(p, p.kind)}</td><td class="num">${money(p.fare, symbol, false)}${p.perPersonMinor == null ? "" : `<small>${money(p.perPersonMinor, symbol, false)} per adult</small>`}</td></tr>`,
    )
    .join("");
  return panel(
    "Price history",
    `${dateLabel(prices.selection.departureDate)} to ${dateLabel(prices.selection.returnDate)} · exact dates`,
    `<canvas class="chart" id="history-chart" role="img" aria-label="Group fare over time. See price observations below."></canvas>
    <div class="legend">${keys}</div><details class="chart-history"><summary>Price observations</summary>
    <div class="scroll"><table><thead><tr><th>Date</th><th>Source</th><th class="num">Fare</th></tr></thead><tbody>${rows}</tbody></table></div></details>`,
  );
}

export function drawChart(canvas, state) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const box = canvas.getBoundingClientRect();
  if (!box.width) return;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = box.width * dpr;
  canvas.height = box.height * dpr;
  ctx.scale(dpr, dpr);
  const style = getComputedStyle(canvas);
  const all = state.prices.history;
  const left = 54;
  const width = Math.max(1, box.width - left - 8);
  const height = box.height - 33;
  const bottom = height + 9;
  const start = all[0].checkedAtMs;
  const end = all.at(-1).checkedAtMs;
  const max = Math.max(...all.map((p) => p.fare)) * 1.07 || 1;
  const min = Math.min(...all.map((p) => p.fare)) * 0.93;
  const x = (time) => left + (start === end ? width / 2 : ((time - start) / (end - start)) * width);
  const y = (fare) => bottom - ((fare - min) / (max - min)) * height;
  ctx.font = "11px system-ui";
  ctx.fillStyle = style.getPropertyValue("--muted");
  ctx.strokeStyle = style.getPropertyValue("--border");
  ctx.lineWidth = 1;
  for (let i = 0; i < 4; i++) {
    const fare = min + ((max - min) * i) / 3;
    const row = y(fare);
    ctx.fillText(money(fare, state.watch.currency), 1, row + 4);
    ctx.beginPath();
    ctx.moveTo(left, row);
    ctx.lineTo(left + width, row);
    ctx.stroke();
  }
  ctx.fillText(dateLabel(start), left, bottom + 18);
  if (end - start >= dayMs) ctx.fillText(dateLabel(end), left + width - 35, bottom + 18);
  let index = 0;
  for (const points of seriesFor(all).values()) {
    const color = palette[index++ % palette.length];
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = 2;
    ctx.setLineDash(points[0].status === "partial" ? [4, 4] : []);
    ctx.beginPath();
    for (const [i, point] of points.entries()) {
      const px = x(point.checkedAtMs);
      const py = y(point.fare);
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.stroke();
    for (const point of points) {
      ctx.beginPath();
      ctx.arc(x(point.checkedAtMs), y(point.fare), 3.2, 0, Math.PI * 2);
      ctx.fill();
    }
  }
}
