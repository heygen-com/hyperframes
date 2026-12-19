import type { BundleOptions } from "@hyperframes/core/compiler";
import { terminalLines } from "@hyperframes/core/terminal-text";
import { normalizeErrorMessage } from "./errorMessage.js";
import { c } from "../ui/colors.js";
import { fontTraceLogger, type FontTraceLogger } from "./traceLogs.js";

/**
 * Bundle a project to a single HTML string AND localize its fonts — fetch and
 * embed `@font-face` rules for every requested family (including families
 * declared only via a remote `<link>`, e.g. Google Fonts) as data URIs.
 *
 * The plain bundle inlines only local stylesheets. Embed remote fonts before
 * capture so a slow stylesheet cannot leave a caption in a fallback face.
 */
export async function bundleWithLocalizedFonts(
  projectDir: string,
  // Cloud preflight supplies its own pass over the unmodified bundle.
  localizeFonts?: (html: string) => Promise<string>,
  bundleOptions?: BundleOptions,
): Promise<string> {
  const { bundleToSingleHtml } = await import("@hyperframes/core/compiler");
  if (localizeFonts) return localizeFonts(await bundleToSingleHtml(projectDir, bundleOptions));
  const inject = await loadFontInjector();
  if (!inject) return bundleToSingleHtml(projectDir, bundleOptions);

  // Render sees file-backed scenes here. Inline templates open later in the browser.
  const { normalizePageFonts } = await import("@hyperframes/core/fonts/embed");
  const html = await bundleToSingleHtml(projectDir, {
    ...bundleOptions,
    normalizePageFonts(document, linkedStyles, sceneStyles) {
      try {
        normalizePageFonts(document, linkedStyles, sceneStyles);
      } catch (err) {
        warnOnce(err, undefined, "Could not normalize system fonts");
      }
    },
  });
  return localizeWithProducer(html, async () => inject);
}

type FontInjector = (html: string, options?: { logger?: FontTraceLogger }) => Promise<string>;

/**
 * Load the render pipeline's `injectDeterministicFontFaces` through the CLI's
 * canonical producer loader. That loader uses a literal dynamic import, which
 * lets tsup see and inline producer into the published CLI bundle. A variable
 * bare-package import is invisible to tsup and silently fails after `npm
 * install`, because producer is intentionally only a workspace devDependency.
 *
 * Returns `null` (not a throw) when the module simply isn't available in this
 * environment, so the caller can treat "producer absent" — a benign, expected
 * condition — differently from "the injector itself failed".
 */
async function loadFontInjector(): Promise<FontInjector | null> {
  try {
    const { loadProducer } = await import("./producer.js");
    const mod = (await loadProducer()) as {
      injectDeterministicFontFaces?: FontInjector;
    };
    return mod.injectDeterministicFontFaces ?? null;
  } catch {
    return null;
  }
}

const warnedFontLocalizationFailures = new Set<string>();

function warnOnce(
  err: unknown,
  warn: (message: string) => void = (m) => console.warn(`   ${c.warn("⚠")} ${terminalLines(m)}`),
  prefix = "Font localization failed; capturing with remote/fallback fonts instead",
): void {
  const message = `${prefix}: ${normalizeErrorMessage(err)}`;
  if (!warnedFontLocalizationFailures.has(message)) {
    warnedFontLocalizationFailures.add(message);
    warn(message);
  }
}

/** Reset the dedup latch — tests only. */
export function __resetFontLocalizationWarningsForTests(): void {
  warnedFontLocalizationFailures.clear();
}

/**
 * Localize fonts via the producer injector, distinguishing two failure modes:
 *
 *  - **Module unavailable** (`loadInjector` yields `null`): benign — producer
 *    isn't in this environment. Return the HTML unchanged, silently; fonts
 *    declared via a remote `<link>` still load at capture time as before.
 *  - **Injector threw** (a fetch layer failed, a family errored past the
 *    injector's own per-family handling): unexpected — surface it ONCE per
 *    distinct message (snapshot/check re-bundle per grid point, so an
 *    un-deduped warning would spam), then fail open to the plain bundle.
 *
 * Per-family resolution failures inside a successful pass are already reported
 * by the injector itself (producer's `warnUnresolvedFonts`); this layer only
 * owns the module-vs-execution distinction and the dedup.
 */
export async function localizeWithProducer(
  html: string,
  loadInjector: () => Promise<FontInjector | null> = loadFontInjector,
  warn?: (message: string) => void,
): Promise<string> {
  const inject = await loadInjector();
  if (!inject) return html;
  try {
    return await inject(html, { logger: fontTraceLogger() });
  } catch (err) {
    warnOnce(err, warn);
    return html;
  }
}
