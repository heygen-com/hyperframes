import type { LintContext, HyperframeLintFinding } from "../context";
import { readAttr, extractScriptTextsAndSrcs } from "../utils";

function inheritsLibrariesFromHost({ options, rawSource }: LintContext): boolean {
  return (
    options.isSubComposition === true || rawSource.trimStart().toLowerCase().startsWith("<template")
  );
}

export const adapterRules: Array<(ctx: LintContext) => HyperframeLintFinding[]> = [
  // missing_lottie_script
  (ctx) => {
    const { tags, scripts } = ctx;
    if (inheritsLibrariesFromHost(ctx)) return [];
    const { texts, srcs } = extractScriptTextsAndSrcs(scripts);

    const hasLottieAttr = tags.some((t) => readAttr(t.raw, "data-lottie-src") !== null);
    const usesLottieApi = texts.some((t) =>
      /lottie\.(loadAnimation|setSpeed|play|stop|destroy)\b/.test(t),
    );
    const hasLottieScript = srcs.some((src) => /lottie/i.test(src));

    if (!(hasLottieAttr || usesLottieApi) || hasLottieScript) return [];
    return [
      {
        code: "missing_lottie_script",
        severity: "error",
        message:
          "Composition uses Lottie but no Lottie script is loaded. The animation will not render.",
        fixHint:
          'Add <script src="https://cdn.jsdelivr.net/npm/lottie-web@5/build/player/lottie_light.min.js"></script> before your Lottie code.',
      },
    ];
  },

  // missing_three_script
  (ctx) => {
    const { scripts } = ctx;
    if (inheritsLibrariesFromHost(ctx)) return [];
    const { texts, srcs } = extractScriptTextsAndSrcs(scripts);

    const usesThree = texts.some((t) => /\bTHREE\./.test(t));
    const hasThreeScript = srcs.some((src) => /three/i.test(src));
    const hasThreeImportMap = texts.some(
      (t) =>
        /["']three["']/.test(t) &&
        /importmap/.test(scripts.find((s) => s.content === t)?.attrs || ""),
    );
    // Matches any import/from whose specifier contains "three" (bare 'three', or a
    // URL/path like .../+esm, esm.sh/three, three.module.js), mirroring the loose
    // /three/i treatment of <script src>.
    const hasThreeModuleImport = texts.some((t) => {
      const onOneLine = t.replace(/\b(import|from)\s+/gi, "$1 ");
      return [...onOneLine.matchAll(/\b(?:import|from)([^;\n]*)/gi)].some(([, rest = ""]) =>
        rest
          .split(/['"]/)
          .slice(1, -1)
          .some((quoted) => /three/i.test(quoted)),
      );
    });

    if (!usesThree || hasThreeScript || hasThreeImportMap || hasThreeModuleImport) return [];
    return [
      {
        code: "missing_three_script",
        severity: "error",
        message:
          "Composition uses Three.js but no Three.js script is loaded. The 3D scene will not render.",
        fixHint:
          'Add <script src="https://cdn.jsdelivr.net/npm/three@0.160/build/three.min.js"></script> before your Three.js code.',
      },
    ];
  },
];
