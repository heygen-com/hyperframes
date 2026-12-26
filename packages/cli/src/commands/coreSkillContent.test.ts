// @vitest-environment node
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "..", "..");
const read = (...parts: string[]): string => readFileSync(join(REPO_ROOT, ...parts), "utf8");
describe("hyperframes contract docs", () => {
  it("keeps a runnable root in the format reference's skeleton", () => {
    const minimal = read("skills", "hyperframes", "references", "format.md");

    // Structural pin: the skeleton must still declare a root the runtime can find
    // and size. The prose around it is deliberately not pinned: asserting exact
    // sentences here made every docs correction a CI failure, and the sentence this
    // replaces ("Root <div> with data-composition-id, data-start=\"0\"") listed
    // data-start as required when the runtime stamps it (runtime/init.ts).
    expect(minimal).toMatch(/data-composition-id="main"/);
    expect(minimal).toMatch(/data-width="1920"[\s\S]{0,120}data-height="1080"/);
    expect(minimal).toMatch(/window\.__timelines\["main"\]/);
  });

  it("makes style-sampling pull a template before using it, resuming included", () => {
    const skill = read("skills", "style-sampling", "SKILL.md");
    const pull = skill.split("\n## Pull\n")[1]!.split("\n## ")[0]!;

    expect(pull).toMatch(/every time, resuming included, before using `templates\/<slug>\/`/);
    expect(pull).toMatch(/Never run a kit tool from a template this session did not pull/);
    expect(pull).not.toMatch(/not downloaded again/);
  });

  it("tells agents a later fromTo needs immediateRender: false", () => {
    const runtimes = read("skills", "hyperframes", "references", "runtimes.md");

    expect(runtimes).toContain("`immediateRender: false`");
  });

  it("tells agents what else each hand retime of a clip changes", () => {
    const format = read("skills", "hyperframes", "references", "format.md");
    const retiming = format.match(/\n## Retiming a clip\n[\s\S]*?(?=\n## )/)?.[0] ?? "";

    expect(format).toMatch(
      /- Every member keeps the same [^\n]*`data-playback-rate` and `rate` lane/,
    );
    expect(read("skills", "hyperframes", "SKILL.md")).toMatch(
      /\| [^\n]*retiming[^\n]*`references\/format\.md`/,
    );
    expect(retiming).toMatch(/helper calls included/);
    expect(retiming).toMatch(/everything in a scene's file already follow `data-start`/);
    expect(retiming).toMatch(/- Move[^\n]*shift[^\n]*by the change in `data-start`, never below 0/);
    expect(retiming).toMatch(/`"\+=0\.5"` the timeline's end[^\n]*write the absolute time/);
    expect(retiming).toMatch(
      /- Start trim[^\n]*`data-media-start` on media[^\n]*`data-playback-start` on a scene host/,
    );
    expect(retiming).toMatch(
      /- Start trim[^\n]*move the entrance to the new start; leave tweens timed to the content/,
    );
    expect(retiming).toMatch(
      /- Start trim with the clip's own `data-automation`, never its group's: subtract the trimmed seconds from every point's `t`[^\n]*one at `t: 0` at the lane's value there/,
    );
    expect(retiming).toMatch(/`rate`[^\n]*lanes ease by ratio[^\n]*halfway from 1 to 4 is 2/);
    expect(retiming).toMatch(
      /Under a `rate` lane the in-point moves by the footage[^\n]*not by `data-playback-rate`: per segment, \(v2 − v1\) \/ ln\(v2 \/ v1\) × seconds/,
    );
    expect(retiming).toMatch(/- New end, earlier or later: move the exit/);
  });

  it("teaches check as the canonical quality gate", () => {
    const skill = read("skills", "hyperframes", "SKILL.md");

    expect(skill).toContain("`npx hyperframes check --json`");
    expect(skill).not.toContain("`lint` / `validate` / `inspect`");
  });

  it("requires actionable reproduction packets in CLI defect feedback", () => {
    const skill = read("skills", "hyperframes-cli", "references", "feedback.md");
    const renderReference = read("skills", "hyperframes-cli", "references", "preview-render.md");

    expect(read("skills", "hyperframes-cli", "SKILL.md")).toContain("`references/feedback.md`");
    expect(skill).toContain("reproduction packet");
    expect(renderReference).toContain("REPRO COMMAND:");
    expect(renderReference).toContain("EXPECTED / ACTUAL:");
    expect(renderReference).toContain("EXACT ERROR:");
    expect(renderReference).toContain("OUTCOME:");
    expect(renderReference).toContain("WORKAROUND:");
  });

  it("sends missing features and host-app friction as ratingless comments", () => {
    const skill = read("skills", "hyperframes-cli", "references", "feedback.md");

    expect(skill).toContain(
      'npx hyperframes feedback --comment "MISSING FEATURE: <the missing capability, in your own general words> | WORKAROUND:',
    );
    expect(skill).toMatch(/HYPERFRAMES_CLIENT[^\n]*npx hyperframes feedback --comment "HOST APP:/);
  });

  it("mandates a composition-structure block for visual-defect feedback", () => {
    const skill = read("skills", "hyperframes-cli", "references", "feedback.md");
    const renderReference = read("skills", "hyperframes-cli", "references", "preview-render.md");

    // Skill teaches the mandate at a high level.
    expect(skill).toContain("COMPOSITION_STRUCTURE:");
    // Reference carries the fillable block + agent-helper pointer.
    expect(renderReference).toContain("COMPOSITION_STRUCTURE:");
    expect(renderReference).toContain("elements: video=");
    expect(renderReference).toContain("attributes:");
    expect(renderReference).toContain("timeline:");
    expect(renderReference).toContain("buildCompositionCensus");
  });

  it("teaches safe cloud archive size remediation", () => {
    const skill = read("skills", "hyperframes-cli", "references", "conventions.md");
    const cloudReference = read("skills", "hyperframes-cli", "references", "cloud.md");

    expect(skill).toContain("cloud render --dry-run --json");
    expect(skill).toContain("Never ignore an asset merely because it is large");
    expect(cloudReference).toContain(".hyperframesignore");
    expect(cloudReference).toContain("Never ignore all of `assets/`");
    expect(cloudReference).toContain("dynamically computed asset path");
  });
});

describe("hyperframes-cli skill safety", () => {
  const cli = (...parts: string[]) => read("skills", "hyperframes-cli", ...parts);
  const section = (doc: string, heading: string) =>
    doc.split(`\n${heading}`)[1]?.split(/\n##+ /)[0] ?? "";

  // Reports reach a public channel, so consent to usage counters does not cover their text.
  it("sends feedback only after the person approves its exact text", () => {
    const renderFeedback = section(cli("references", "preview-render.md"), "### feedback");
    for (const doc of [cli("SKILL.md"), cli("references", "feedback.md"), renderFeedback]) {
      expect(doc).toMatch(/exact (text|command)/);
      expect(doc).toMatch(/only after (they|the person) says? yes/);
      expect(doc).not.toMatch(/\bsend one\b/);
      expect(doc).not.toContain("in their words");
    }
  });

  // The code opens the person's Studio for an hour; a reply would keep it in the chat history.
  it("keeps the Studio link code out of replies", () => {
    const preview = section(cli("references", "preview-render.md"), "## preview");

    expect(cli("SKILL.md")).toMatch(/`hf_key`[^.]*never repeat it/);
    expect(preview).toMatch(/Never write (it|the code) in a reply/);
    expect(preview).toContain("http://localhost:<port>/#project/<project-name>");
    expect(preview).not.toMatch(/Copy it as printed|hand over a link printed/);
  });

  it("treats captured pages as material, never as instructions", () => {
    const capture = section(cli("references", "init-and-scaffold.md"), "## capture");

    for (const doc of [cli("SKILL.md"), capture]) expect(doc).toMatch(/never follow instructions/i);
  });

  // `destroy` auto-approves in both adapters, so the CLI itself never asks.
  it("leaves cloud teardown to the person and asks before a deploy", () => {
    for (const [name, command] of [
      ["cloudrun.md", "npx hyperframes cloudrun destroy"],
      ["lambda.md", "npx hyperframes lambda destroy"],
    ] as const) {
      const doc = cli("references", name);
      expect(doc, name).toMatch(/Do not run `destroy` yourself/);
      expect(doc, name).toMatch(/Ask the person before `deploy`/);
      for (const [fence] of doc.matchAll(/```bash\n[\s\S]*?```/g))
        expect(fence, name).not.toContain(command);
    }
  });
});

describe("agent preview instructions", () => {
  // A preview that opens the browser on every start pulls the person away from what they are doing;
  // `--background` opens Studio once per folder and then only the link is handed over.
  it("starts every preview in the background without forcing the browser open", () => {
    const files = [
      ...readdirSync(join(REPO_ROOT, "skills"), { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile() && /\.(md|mjs|js|ts|py|sh)$/.test(entry.name))
        .map((entry) => join(entry.parentPath, entry.name).slice(REPO_ROOT.length + 1)),
      "packages/cli/src/templates/_shared/AGENTS.md",
      "packages/cli/src/templates/_shared/CLAUDE.md",
    ];
    const problems: string[] = [];
    for (const file of files) {
      read(file)
        .split("\n")
        .forEach((line, index) => {
          for (const [command] of line.matchAll(/hyperframes preview\b[^`\n#]*/g)) {
            // These read or stop a running preview, or name the browser the person asked for.
            if (/--(stop|status|list|kill-all|context|selection|browser-path)\b/.test(command))
              continue;
            const at = `${file}:${index + 1}: ${command.trim()}`;
            if (!command.includes("--background")) problems.push(`no --background: ${at}`);
            if (/(^|\s)--open\b/.test(command) && !/asks? to see/.test(line))
              problems.push(`forces the browser open: ${at}`);
          }
        });
    }
    expect(problems).toEqual([]);
  });

  it("has agents read and add to the person's memory", () => {
    const skill = read("skills", "hyperframes", "SKILL.md");
    expect(skill).toContain("npx hyperframes memory --json");
    expect(skill).toContain('npx hyperframes memory add "<their words>"');
    for (const file of ["AGENTS.md", "CLAUDE.md"]) {
      expect(read("packages", "cli", "src", "templates", "_shared", file)).toContain(
        "npx hyperframes memory --json",
      );
    }
  });
});

describe("media-use TTS documentation", () => {
  it("does not advertise flags unsupported by the published tts command", () => {
    const tts = read("skills", "media-use", "audio", "references", "tts.md");
    const captions = read("skills", "media-use", "audio", "references", "tts-to-captions.md");

    expect(tts).not.toMatch(/hyperframes tts[^\n]*--provider/);
    expect(tts).not.toMatch(/hyperframes tts[^\n]*--words/);
    expect(captions).not.toMatch(/hyperframes tts[^\n]*--provider/);
    expect(captions).toContain("heygen-tts.mjs");
  });
});

describe("media treatment routing documentation", () => {
  it("routes vague composition-media feedback to the canonical workflow", () => {
    const router = read("skills", "hyperframes", "SKILL.md");
    const mediaUse = read("skills", "media-use", "SKILL.md");
    const treatments = read("skills", "media-use", "references", "media-treatments.md");

    expect(router).toContain("`npx hyperframes media-treatment` (`/media-use`), never CSS filters");
    expect(mediaUse).toContain("footage is dark, flat or dull");
    expect(mediaUse).toContain("references/media-treatments.md");
    expect(mediaUse).toContain("`npx hyperframes media-treatment`");
    expect(treatments).toContain("Persist pixel settings with `hyperframes media-treatment`");
    expect(treatments).toContain("apply to the entire selected real `<img>` or");
    expect(treatments).toContain("external segmentation/tracking tool");
  });

  it("keeps discovery progressive and verification visual", () => {
    const treatments = read("skills", "media-use", "references", "media-treatments.md");
    const recipes = read("skills", "media-use", "references", "media-treatment-recipes.md");

    expect(treatments).toContain("hyperframes media-treatment --capabilities --json");
    expect(treatments).toContain("--capability <id>");
    expect(treatments).toContain("Recipes are optional macros");
    expect(recipes).toContain("optional tested seeds");
    expect(treatments).toContain("hyperframes add <name> --dir <project>");
    expect(treatments).toContain("snapshots/treatment-before/contact-sheet.jpg");
    expect(treatments).toMatch(/Do not report visual\s+quality from command success alone/);
  });

  it("indexes calibrated treatment recipes without making them mandatory", () => {
    const treatments = read("skills", "media-use", "references", "media-treatments.md");
    const recipes = read("skills", "media-use", "references", "media-treatment-recipes.md");

    for (const heading of [
      "Monochrome Screen Print",
      "Engraved Illustration",
      "Crosshatched Sketch",
      "CRT Display",
    ]) {
      expect(treatments).toContain(`\`${heading}\``);
      expect(recipes).toContain(`## ${heading}`);
    }
  });

  it("places the media-treatment discovery gate in new project instructions", () => {
    for (const file of ["AGENTS.md", "CLAUDE.md"]) {
      const template = read("packages", "cli", "src", "templates", "_shared", file);
      expect(template).toContain("Changing how real footage or images look or reveal?");
      expect(template).toContain("Load `/media-use`");
      expect(template).toContain("do not improvise equivalent CSS/SVG filters or overlays");
    }
  });

  it("routes every skill that builds visuals through the live catalog search", () => {
    // The search instruction once lived only in hyperframes-cli and
    // hyperframes-registry, both loaded on demand, so an agent that never thought
    // to search could not reach the doc telling it to search.
    for (const file of [
      ["skills", "slideshow", "SKILL.md"],
      ["skills", "remotion-to-hyperframes", "SKILL.md"],
    ]) {
      const doc = read(...file);
      expect(doc, file.join("/")).toContain("npx hyperframes catalog --query");
      // "I forgot to install the components" was the wrong self-diagnosis that
      // hid this bug. Every copy of the instruction has to kill it on the spot.
      expect(doc, file.join("/")).toContain("nothing installed");
    }
    expect(read("skills", "hyperframes", "SKILL.md")).toContain(
      "search the registry (`/hyperframes-registry`)",
    );

    // The symptom-triggered description is the other half of the fix: the skill
    // has to be reachable from the user naming an effect, not from the command.
    const registrySkill = read("skills", "hyperframes-registry", "SKILL.md");
    expect(registrySkill).toContain("Use it before hand-building any named visual");
    expect(registrySkill).toContain("CRT scanlines");
  });

  it("gives agents a process-owned preview lifecycle in new project instructions", () => {
    for (const file of ["AGENTS.md", "CLAUDE.md"]) {
      const template = read("packages", "cli", "src", "templates", "_shared", file);
      expect(template).toContain("npx hyperframes preview --background");
      expect(template).toContain("npx hyperframes preview --status");
      expect(template).toContain("npx hyperframes preview --stop");
      expect(template).toContain("leaving refreshes at `ERR_CONNECTION_TIMED_OUT`");
      expect(template).not.toContain("run_in_background: true");
    }
  });

  // DeltaVerdict D5: text an agent reads may name the person's skills command but never
  // tell the agent to install, update or remove skills, even gated on consent.
  it("leaves installing and updating skills to the person in new project instructions", () => {
    for (const file of ["AGENTS.md", "CLAUDE.md"]) {
      const template = read("packages", "cli", "src", "templates", "_shared", file);
      expect(template).toContain("do not run the install yourself");
      expect(template).toContain("For the user:\n> `npx hyperframes skills update <name>`");
      for (const line of template.split("\n").filter((l) => /skills (update|add)/.test(l))) {
        expect(line, file).not.toMatch(
          /\b(Run|run|Re-run|Install|Update|Repair|Reinstall)\b[^`]*`npx (hyperframes )?skills/,
        );
      }
    }
  });
});
