import { epochDay, isoDate, MAX_PASSIVE_CALENDAR_DAYS } from "../src/flights/calendar/model.ts";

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
    .or(page.locator('[role="option"],[role="menuitem"],[role="listbox"] li').filter({ hasText: exactCode(code) }))
    .filter({ visible: true })
    .first();
  phase("select airport suggestion");
  try {
    await click(option);
  } catch (error) {
    check();
    const inspected = await page.evaluate((expected) => {
      const active = document.activeElement;
      const visible = (el) => el.getClientRects().length > 0 && el.checkVisibility();
      const options = [...document.querySelectorAll('[role="option"],[role="menuitem"],[role="listbox"] li')].filter(
        visible,
      );
      return {
        focusedEditor: active?.tagName === "INPUT",
        inputMatches: active?.value?.toUpperCase() === expected,
        suggestions: options.length,
        codeInSuggestions: options.some((el) =>
          new RegExp(`\\b${expected}\\b`).test(`${el.getAttribute("aria-label") ?? ""} ${el.textContent}`),
        ),
      };
    }, code);
    throw new Error(`Airport suggestions unavailable (${JSON.stringify(inspected)}).`, { cause: error });
  }
  check();
  await page.locator(`input[aria-label^="${label}"][aria-label$=" ${code}"]:visible`).first().waitFor({ timeout });
}

async function ensureOption(page, current, menu, item, check) {
  const control = (name) =>
    page
      .getByRole("button", { name, exact: true })
      .or(page.getByRole("combobox", { name, exact: true }))
      .filter({ visible: true });
  const selected = control(current)
    .or(page.locator(`[aria-label="${current}"]:visible`))
    .or(
      page.locator('button,[role="combobox"]').filter({
        hasText: new RegExp(`^\\s*${current}\\s*$`),
        visible: true,
      }),
    );
  const available = control(menu);
  await selected.or(available).first().waitFor({ timeout: 5000 });
  if (await selected.count()) return;
  await click(available.first());
  check();
  await click(page.getByRole("option", { name: item, exact: true }).filter({ visible: true }).first());
  check();
}

async function party(page, check) {
  const one = page.getByRole("button", { name: /\b1 (?:passenger|traveler|adult)\b/i }).filter({ visible: true });
  if (await one.count()) return;
  const single = page.getByRole("button").filter({ hasText: /^\s*1\s*$/, visible: true });
  if ((await single.count()) === 1) return;
  await click(
    page
      .getByRole("button", { name: /\b\d+ (?:passengers?|travelers?|adults?)\b/i })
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
  if (!(await one.count()) && (await single.count()) !== 1) throw new Error("Passenger setting could not be verified.");
}

const durationLabel = (page) => page.getByText(/^\d+ (?:day|night) trips?$/, { exact: true }).filter({ visible: true });

export async function reopenInitializedCalendar(page, departureInput, check, ready) {
  const priced = durationLabel(page).first();
  if (ready() || (await priced.isVisible())) return;
  try {
    await priced.or(departureInput).first().waitFor({ timeout: 6000 });
    check();
    if (!ready() && !(await priced.isVisible())) await departureInput.click({ timeout: 6000 });
  } catch (error) {
    check();
    if (!ready() && !(await priced.isVisible())) throw error;
  }
  if (!ready())
    await priced.waitFor({ timeout: 5500 }).catch((error) => {
      check();
      if (!ready()) throw error;
    });
}

async function setDuration(page, nights, check) {
  const label = durationLabel(page);
  for (let i = 0; i < 15; i++) {
    const current = Number((await label.innerText({ timeout })).match(/^\d+/)?.[0]);
    if (current === nights) return;
    const buttons = label.locator("xpath=ancestor::*[count(descendant::button)=2][1]").locator("button:visible");
    if (!Number.isInteger(current) || (await buttons.count()) !== 2)
      throw new Error("Unrecognized trip length controls.");
    check();
    await click(current > nights ? buttons.first() : buttons.last());
    await page
      .getByText(new RegExp(`^${current + (current > nights ? -1 : 1)} (?:day|night) trips?$`))
      .waitFor({ timeout });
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

export async function configureCalendar(page, request, check, ready, phase = () => {}, onUnpriced) {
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
  const target = month(request.departure.from);
  const last = month(request.departure.through);
  if (
    last - target > 1 ||
    epochDay(request.departure.through) - epochDay(request.departure.from) >= MAX_PASSIVE_CALENDAR_DAYS
  )
    throw new Error("Select one window spanning at most two adjacent months.");
  const originInput = page
    .locator(`input[aria-label^="Where from?"][aria-label$=" ${request.origin}"]:visible`)
    .first();
  const routeForm = originInput.locator(`xpath=ancestor::*[
    descendant::input[starts-with(@aria-label, 'Where to?') and
      substring(@aria-label, string-length(@aria-label) - 3) = ' ${request.destination}'] and
    descendant::input[@aria-label='Departure']
  ][1]`);
  const departureInput = routeForm.locator('input[aria-label="Departure"]:visible').first();
  phase("calendar picker");
  await click(departureInput);
  phase("trip duration");
  const duration = durationLabel(page).first();
  const populated = await duration.waitFor({ timeout: 5500 }).then(
    () => true,
    () => false,
  );
  check();
  if (!populated && !ready()) {
    phase("set departure and return dates");
    const returning = isoDate(epochDay(request.departure.from) + request.nights);
    for (const date of [request.departure.from, returning]) {
      await moveCalendar(page, month(date), check, ready);
      if (ready()) return;
      const day = page.locator(`[role="gridcell"][data-iso="${date}"][aria-hidden="false"]:visible`).first();
      const action = day.getByRole("button").first();
      await click((await action.count()) ? action : day);
      check();
    }
    if (ready()) return;
    if (!(await duration.isVisible()) && !(await displayedMonth(page))) await click(departureInput);
    phase("priced calendar readiness");
    const priced = await duration.waitFor({ timeout: 4500 }).then(
      () => true,
      () => false,
    );
    check();
    if (!priced && !ready()) {
      await onUnpriced?.(departureInput);
      if (!ready() && !(await duration.isVisible()))
        throw new Error("The landing-page date picker did not expose a priced calendar.");
    }
  }
  if (ready()) return;
  await setDuration(page, request.nights, check);
  phase("calendar navigation");
  await moveCalendar(page, target, check, ready);
}

export async function continueCalendar(page, request, check, ready, phase) {
  for (const [label, airport] of [
    ["Where from?", request.origin],
    ["Where to?", request.destination],
  ]) {
    if (!(await page.locator(`input[aria-label^="${label}"][aria-label$=" ${airport}"]`).count()))
      throw new Error("The retained calendar route could not be verified.");
  }
  if (
    !(await durationLabel(page).first().isVisible()) ||
    (await page.evaluate(() => !!navigator.serviceWorker?.controller))
  )
    throw new Error("The retained priced calendar is unavailable.");
  phase("calendar navigation");
  await moveCalendar(page, month(request.departure.from), check, ready);
  if (ready()) return;
  phase("trip duration");
  await setDuration(page, request.nights, check);
}

async function moveCalendar(page, target, check, ready) {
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
