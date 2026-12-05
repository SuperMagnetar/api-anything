// Offline: node examples/calendar-har.mjs capture.har [manifest.json]
import { readFile, stat } from "node:fs/promises";
import { importCalendarHar, inspectCalendarHar } from "api-anything/flights";

const [file, manifest, ...extra] = process.argv.slice(2);
if (!file || extra.length) {
  console.error("Usage: node examples/calendar-har.mjs capture.har [manifest.json]");
  process.exitCode = 2;
} else {
  const localJson = async (path) => {
    if ((await stat(path)).size > 64 * 1024 * 1024) throw Error("input too large");
    return JSON.parse(await readFile(path, "utf8"));
  };
  try {
    const har = await localJson(file);
    const result = manifest ? importCalendarHar(har, await localJson(manifest)) : inspectCalendarHar(har);
    console.log(JSON.stringify(result, null, 2));
  } catch {
    console.error("Calendar HAR validation failed. Check the local file and manifest.");
    process.exitCode = 1;
  }
}
