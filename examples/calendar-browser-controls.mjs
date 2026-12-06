import { epochDay } from "../src/flights/calendar/model.ts";

const timeout = 2500;
const click = (locator) => locator.click({ timeout });
const month = (date) => Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7));
const exactCode = (code) => new RegExp(`\\b${code}\\b`);

async function airport(page, label, code, check, phase) {
  const field = page
    .getByRole("combobox", { name: new RegExp(label) })
    .filter({ visible: true })
    .first();
  const input = (await field.count()) ? field : page.locator(`input[aria-label^="${label}"]:visible`).first();
  await input.waitFor({ timeout });
  if (exactCode(code).test((await input.getAttribute("aria-label")) ?? "")) return;
  phase("open airport selector");
  await click(input);
  check();
  const editor = page.locator("input:focus");
  phase("enter airport code");
  await editor.press("ControlOrMeta+a", { timeout });
  await editor.pressSequentially(code, { delay: 110, timeout });
  check();
  const option = page
    .getByRole("option", { name: exactCode(code) })
    .filter({ visible: true })
    .first();
  phase("select airport suggestion");
  await click(option);
  check();
}

async function ensureOption(page, current, menu, item, check) {
  const control = (name) =>
    page
      .getByRole("button", { name, exact: true })
      .or(page.getByRole("combobox", { name, exact: true }))
      .filter({ visible: true });
  if (await control(current).count()) return;
  await click(control(menu).first());
  check();
  await click(page.getByRole("option", { name: item, exact: true }).filter({ visible: true }).first());
  check();
}

async function party(page, check) {
  const one = page.getByRole("button", { name: "1 passenger", exact: true }).filter({ visible: true });
  if (await one.count()) return;
  await click(
    page
      .getByRole("button", { name: /^\d+ passengers?$/ })
      .filter({ visible: true })
      .first(),
  );
  for (const group of ["Adults", "Children", "Infants in seat", "Infants on lap"]) {
    const row = page.getByText(group, { exact: true }).filter({ visible: true }).locator("..");
    if (!(await row.count())) {
      if (group === "Adults") throw new Error("Unrecognized passenger controls.");
      continue;
    }
    const buttons = row.getByRole("button");
    for (let i = 0; i < 9; i++) {
      const text = await row.innerText({ timeout });
      const count = Number(text.match(/\b\d+\b/)?.[0]);
      const wanted = group === "Adults" ? 1 : 0;
      if (!Number.isInteger(count) || (await buttons.count()) !== 2)
        throw new Error("Unrecognized passenger controls.");
      if (count === wanted) break;
      check();
      await click(count > wanted ? buttons.first() : buttons.last());
    }
  }
  await click(page.getByRole("button", { name: "Done", exact: true }).filter({ visible: true }).last());
  if (!(await one.count())) throw new Error("Passenger setting could not be verified.");
}

async function setDuration(page, nights, check) {
  const label = page.getByText(/^\d+ day trips$/, { exact: true }).filter({ visible: true });
  for (let i = 0; i < 15; i++) {
    const current = Number((await label.innerText({ timeout })).match(/^\d+/)?.[0]);
    if (current === nights) return;
    const buttons = label.locator("..").getByRole("button");
    if (!Number.isInteger(current) || (await buttons.count()) !== 2)
      throw new Error("Unrecognized trip length controls.");
    check();
    await click(current > nights ? buttons.first() : buttons.last());
    await page.getByText(`${current + (current > nights ? -1 : 1)} day trips`, { exact: true }).waitFor({ timeout });
  }
  throw new Error("Trip length adjustment budget exhausted.");
}

export async function displayedMonth(page) {
  return page.locator('[role="gridcell"][data-iso][aria-hidden="false"]').evaluateAll((cells) => {
    const shown = cells.filter((cell) => {
      const r = cell.getBoundingClientRect();
      return (
        r.width > 0 &&
        r.height > 0 &&
        r.left >= 0 &&
        r.right <= innerWidth &&
        r.top >= 0 &&
        r.bottom <= innerHeight &&
        cell.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
      );
    });
    return shown[0]?.getAttribute("data-iso")?.slice(0, 7);
  });
}

export async function configureCalendar(page, request, check, ready, phase = () => {}) {
  if (
    request.mode !== "fixed-duration" ||
    request.adults !== 1 ||
    request.cabin !== "economy" ||
    request.currency !== "USD"
  )
    throw new Error("The browser collector currently supports one adult, Economy and USD.");
  phase("trip type");
  await ensureOption(page, "Round trip", /round trip|one way|multi.city/i, "Round trip", check);
  phase("origin");
  await airport(page, "Where from?", request.origin, check, (step) => phase(`origin: ${step}`));
  phase("destination");
  await airport(page, "Where to?", request.destination, check, (step) => phase(`destination: ${step}`));
  phase("passengers");
  await party(page, check);
  phase("cabin");
  await ensureOption(page, "Economy", /economy|business|first/i, "Economy", check);
  phase("currency");
  await ensureOption(page, "Currency USD", /^Currency /, "USD", check);
  check();
  phase("calendar picker");
  await click(page.locator('input[aria-label="Departure"]:visible').first());
  phase("trip duration");
  await setDuration(page, request.nights, check);
  phase("calendar navigation");
  const target = month(request.departure.from);
  const last = month(request.departure.through);
  if (last - target > 1 || epochDay(request.departure.through) - epochDay(request.departure.from) >= 62)
    throw new Error("Select one window spanning at most two adjacent months.");
  let prior;
  for (let i = 0; i < 14; i++) {
    check();
    if (ready()) return;
    const visible = await displayedMonth(page);
    if (!visible || visible === prior) throw new Error("The calendar did not advance.");
    const position = month(visible);
    if (position === target) return;
    prior = visible;
    const direction = position < target ? "Next" : "Previous";
    await click(page.locator(`button[aria-label="${direction}"]:visible`).first());
    await page.waitForTimeout(1400);
  }
  throw new Error("Calendar navigation budget exhausted.");
}
