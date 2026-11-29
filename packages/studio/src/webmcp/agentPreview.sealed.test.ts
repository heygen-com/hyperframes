// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest";
import type { DomEditSelection } from "../components/editor/domEditingTypes";
import { resolveFoundSelection } from "../components/editor/previewSelection";
import { sealedPreviewFrame } from "../player/lib/sealedPreviewFrame.test-helpers";
import { PARITY_MODES as MODES, type ParityMode } from "../../tests/parityModes";
import { agentPreview } from "./agentPreview";
import {
  studioAddAnimation,
  studioAddKeyframe,
  studioDeleteAnimation,
  studioUpdateAnimation,
} from "./tools/animationTools";
import { studioSetStyle, studioSetText } from "./tools/contentTools";
import { studioInspect } from "./tools/inspectTools";
import { buildStudioLook, collectStudioLookScene, type StudioLook } from "./tools/lookTools";
import { studioSelect } from "./tools/selectionTools";
import { studioTransform, type StudioTransformResult } from "./tools/transformTools";
import type { StudioSelectResult } from "./tools/selectionTools";
import { expectOk, lookSnapshot, sourceHandle, studioAgentToolsDeps } from "./webmcpTestUtils";

const FIXTURE = `
  <div data-composition-id="main" data-width="1920" data-height="1080">
    <div id="card" class="clip"><h1 id="target">Ship it</h1></div>
  </div>`;
const CONTEXT = { activeCompositionPath: "index.html", isMasterView: false };

afterEach(() => {
  document.body.innerHTML = "";
});

function previewPage(mode: ParityMode, film: string) {
  if (mode === "sealed") {
    document.body.innerHTML = film;
    return { iframe: sealedPreviewFrame().iframe, page: document };
  }
  const iframe = document.createElement("iframe");
  document.body.append(iframe);
  const page = iframe.contentDocument!;
  page.body.innerHTML = film;
  return { iframe, page };
}

/** Studio's agent tools on a preview of FIXTURE, whose #target paints at `box`. */
function studioIn(mode: ParityMode, film = FIXTURE) {
  const { iframe, page } = previewPage(mode, film);
  const target = page.getElementById("target")!;
  const box = { x: 10, y: 20, width: 300, height: 60 };
  target.getBoundingClientRect = () =>
    ({
      ...box,
      top: box.y,
      left: box.x,
      right: box.x + box.width,
      bottom: box.y + box.height,
    }) as DOMRect;
  const preview = agentPreview(() => iframe, "index.html");
  const applySelection = vi.fn<(selection: DomEditSelection) => void>();
  const deps = studioAgentToolsDeps({
    preview,
    readNow: preview.readNow,
    getProjectId: () => "project-a",
    buildSelection: (found) => resolveFoundSelection(iframe, found, CONTEXT),
    applySelection,
    getAnimationsForSelection: async (selection) =>
      selection.id === "target" ? [{ id: "fade" }] : [],
  });
  return { page, preview, deps, target, box, applySelection, handle: sourceHandle("target") };
}

describe.each(MODES)("agent tools on a %s preview", (mode) => {
  it("looks at the scene the preview's page holds, with a handle for each layer", async () => {
    const { page, preview } = studioIn(mode);
    const look = (scene: Awaited<ReturnType<typeof preview.scene>>) =>
      expectOk<StudioLook>(buildStudioLook(lookSnapshot({ projectId: "project-a", scene })));

    const seen = look(await preview.scene(null));

    expect(seen.sceneStatus).toBe("ready");
    expect(seen.elements.map((element) => element.handle)).toEqual([
      sourceHandle("card"),
      sourceHandle("target"),
    ]);
    expect(seen.elements).toEqual(look(collectStudioLookScene(page, "index.html", null)).elements);
  });

  it("finds a layer past the frame's first page of layers", async () => {
    const before = Array.from({ length: 2_048 }, (_, i) => `<div id="layer-${i}"></div>`).join("");
    const { preview } = studioIn(
      mode,
      FIXTURE.replace('<div id="card"', `${before}<div id="card"`),
    );

    const look = expectOk<StudioLook>(
      buildStudioLook(lookSnapshot({ projectId: "project-a", scene: await preview.scene(null) }), {
        filter: "h1",
      }),
    );

    expect(look.elements.map((element) => element.handle)).toEqual([sourceHandle("target")]);
  });

  it("selects an element by its handle", async () => {
    const { deps, handle, applySelection } = studioIn(mode);

    const selected = expectOk<StudioSelectResult>(await studioSelect(deps, handle));

    expect(selected.tagName).toBe("h1");
    expect(selected.box).toEqual({ x: 10, y: 20, width: 300, height: 60 });
    expect(applySelection.mock.calls.map(([selection]) => selection.id)).toEqual(["target"]);
  });

  it("inspects an element by its handle", async () => {
    const { deps, handle } = studioIn(mode);

    const inspected = expectOk(await studioInspect(deps, { handle }));

    expect(inspected).toMatchObject({ tagName: "h1", text: "Ship it" });
  });

  it("writes a style to an element by its handle", async () => {
    const { deps, handle, target } = studioIn(mode);
    const setStyle = vi.fn(
      async (_selection: DomEditSelection, property: string, value: string) => {
        target.style.setProperty(property, value);
        return { ok: true as const };
      },
    );

    const result = await studioSetStyle(
      { ...deps, setStyle },
      { handle, styles: { opacity: "0.5" } },
    );

    expect(result).toMatchObject({ ok: true, applied: { opacity: "0.5" } });
    expect(setStyle.mock.calls.map(([selection, ...style]) => [selection.id, ...style])).toEqual([
      ["target", "opacity", "0.5"],
    ]);
  });

  it("reads a move, resize and turn it made off the preview's element", async () => {
    const { deps, handle, box } = studioIn(mode);
    const moveTo = vi.fn(async (_selection: DomEditSelection, next: { x: number; y: number }) => {
      Object.assign(box, next);
    });
    const resizeTo = vi.fn(
      async (_selection: DomEditSelection, next: { width: number; height: number }) => {
        Object.assign(box, next);
      },
    );
    const rotateTo = vi.fn(
      async (_selection: DomEditSelection, _next: { angle: number }) => undefined,
    );

    const moved = expectOk<StudioTransformResult>(
      await studioTransform(
        { ...deps, moveTo, resizeTo, rotateTo },
        { handle, x: 40, y: 50, width: 200, height: 80, rotate: 15 },
      ),
    );

    expect(moved.applied).toEqual(["resize", "move"]);
    expect(moved.box).toEqual({ x: 40, y: 50, width: 200, height: 80 });
    expect(moveTo.mock.calls.map(([selection, next]) => [selection.id, next])).toEqual([
      ["target", { x: 40, y: 50 }],
    ]);
    expect(resizeTo.mock.calls.map(([selection, next]) => [selection.id, next])).toEqual([
      ["target", { width: 200, height: 80 }],
    ]);
    expect(rotateTo.mock.calls.map(([selection, next]) => [selection.id, next])).toEqual([
      ["target", { angle: 15 }],
    ]);
  });

  it("reads new text it wrote off the preview's element", async () => {
    const { deps, handle, target } = studioIn(mode);
    const setText = vi.fn(async (_selection: DomEditSelection, value: string, _field?: string) => {
      target.textContent = value;
      return { ok: true as const };
    });

    const result = await studioSetText({ ...deps, setText }, { handle, text: "Shipped" });

    expect(result).toMatchObject({ ok: true, text: "Shipped", changed: true });
    expect(setText.mock.calls.map(([selection, ...rest]) => [selection.id, ...rest])).toEqual([
      ["target", "Shipped", "self:0:h1"],
    ]);
  });

  it("writes the text field it names on an element with two", async () => {
    const film = FIXTURE.replace(">Ship it<", "><span>Ship</span><span>it</span><");
    const { deps, handle, target } = studioIn(mode, film);
    const setText = vi.fn(async (_selection: DomEditSelection, value: string, field?: string) => {
      const index = Number(field?.split(":")[1]);
      target.children[index]!.textContent = value;
      return { ok: true as const };
    });

    const result = await studioSetText(
      { ...deps, setText },
      { handle, text: "now", field: "child:1:span" },
    );

    expect(result).toMatchObject({ ok: true, changed: true });
    expect(setText.mock.calls.map(([, , field]) => field)).toEqual(["child:1:span"]);
    expect(target.innerHTML).toBe("<span>Ship</span><span>now</span>");
  });

  it("adds, changes, keyframes and deletes an animation on the element by its handle", async () => {
    const { deps, handle } = studioIn(mode);
    const written: string[] = [];
    const wrote =
      (what: string) =>
      async (selection: DomEditSelection, ...args: unknown[]) => {
        written.push(`${what} ${selection.id} ${JSON.stringify(args)}`);
        return true;
      };
    const animated = {
      ...deps,
      addAnimation: wrote("add"),
      updateAnimation: wrote("update"),
      addKeyframe: async (selection: DomEditSelection, ...args: unknown[]) =>
        void (await wrote("keyframe")(selection, ...args)),
      deleteAnimation: wrote("delete"),
    };

    const results = [
      await studioAddAnimation(animated, { handle, method: "to" }),
      await studioUpdateAnimation(animated, { handle, animationId: "fade", duration: 2 }),
      await studioAddKeyframe(animated, {
        handle,
        animationId: "fade",
        percent: 50,
        properties: { opacity: 0.5 },
      }),
      await studioDeleteAnimation(animated, { handle, animationId: "fade" }),
    ];

    expect(results.map((result) => result.ok)).toEqual([true, true, true, true]);
    expect(written).toEqual([
      'add target ["to"]',
      'update target ["fade",{"duration":2}]',
      'keyframe target ["fade",50,{"opacity":0.5}]',
      'delete target ["fade"]',
    ]);
  });
});

describe("studio_look before the timeline is known", () => {
  it("says the scene is still loading, and lists nothing", () => {
    const look = expectOk<StudioLook>(
      buildStudioLook(
        lookSnapshot({
          duration: 0,
          scene: { status: "ready", items: [], drillInItem: null },
        }),
      ),
    );

    expect(look.sceneStatus).toBe("loading");
    expect(look.elements).toEqual([]);
  });
});
