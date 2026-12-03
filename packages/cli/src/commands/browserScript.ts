import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

// A one-file build (the Auto steps bundle) carries the scripts inline, as it has no folder of its own beside it.
const inline = (globalThis as { __hfBrowserScripts?: Record<string, string> }).__hfBrowserScripts;

export function loadBrowserScript(name: string): string {
  const carried = inline?.[name];
  if (carried !== undefined) return carried;
  const candidates = [join(__dirname, name), join(__dirname, "commands", name)];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return readFileSync(candidate, "utf-8");
  }
  throw new Error(`Missing browser script ${name}`);
}
