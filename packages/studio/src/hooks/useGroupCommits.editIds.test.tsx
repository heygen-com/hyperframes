// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { claimIdsSeenByFlush } from "../utils/trackedClaim.testUtils";
import { makeSelection } from "./domSelectionTestHarness";
import { registerPreviewStandIn } from "../components/editor/previewDrafts";
import { previewRequest } from "../player/lib/previewChannel";
import { useGroupCommits } from "./useGroupCommits";

vi.mock("../player/lib/previewChannel", () => ({
  frameAccepts: () => undefined,
  previewRequest: vi.fn(),
}));

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => vi.unstubAllGlobals());

function stubServer() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) =>
      Response.json(
        url.includes("/file-mutations/")
          ? { content: "<html>grouped</html>", groupId: "Group 1" }
          : { content: "<html>before</html>" },
      ),
    ),
  );
}

async function mountGroupCommits(
  recordEdit: Parameters<typeof useGroupCommits>[0]["editHistory"]["recordEdit"],
  showToast = vi.fn(),
) {
  let commits!: ReturnType<typeof useGroupCommits>;
  function Probe() {
    commits = useGroupCommits({
      activeCompPath: "index.html",
      showToast,
      writeProjectFile: async () => {},
      editHistory: { recordEdit },
      projectIdRef: { current: "demo" },
      reloadPreview: vi.fn(),
      clearDomSelection: vi.fn(),
      timelineElements: [],
    });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Probe />));
  return { commits: () => commits, unmount: () => act(async () => root.unmount()) };
}

const member = (id: string) => {
  const element = document.createElement("div");
  element.id = id;
  document.body.append(element);
  return makeSelection(id, element);
};

it("groups under an edit a flush waits on", async () => {
  stubServer();
  const { claimed, flushed } = await claimIdsSeenByFlush(async (recordEdit) => {
    const mounted = await mountGroupCommits(recordEdit);
    await mounted.commits().groupSelection([member("a"), member("b")]);
    await mounted.unmount();
  });
  expect(claimed).toHaveLength(1);
  expect(flushed).toContain(claimed[0]);
});

it("ungroups under an edit a flush waits on", async () => {
  stubServer();
  const { claimed, flushed } = await claimIdsSeenByFlush(async (recordEdit) => {
    const mounted = await mountGroupCommits(recordEdit);
    await mounted.commits().ungroupSelection(member("group"));
    await mounted.unmount();
  });
  expect(claimed).toHaveLength(1);
  expect(flushed).toContain(claimed[0]);
});

describe("a preview Studio cannot script", () => {
  const boxes = {
    "00000000000000aa:1": { left: 300, top: 300, width: 240, height: 160 },
    "00000000000000aa:2": { left: 640, top: 420, width: 240, height: 160 },
  };
  const isHandle = (value: string): value is keyof typeof boxes => value in boxes;

  const answer = (withOffsets: boolean) =>
    vi.mocked(previewRequest).mockImplementation(async (_iframe, kind, params) => {
      if (kind === "query") {
        const source = { file: null, compositionId: "main", originalCompositionId: null };
        return { matches: [{ handle: "00000000000000aa:3", source }], truncated: false };
      }
      const { handles } = params as { handles: string[] };
      return {
        elements: handles.filter(isHandle).map((handle) => {
          const { left, top, width, height } = boxes[handle];
          return {
            rect: { x: left, y: top, width, height },
            angle: 0,
            corners: null,
            source: null,
            clipPath: null,
            layout: { width, height },
            visible: true,
            members: null,
            ...(withOffsets && { offset: { left, top } }),
          };
        }),
        children: null,
      };
    });

  async function groupTwo(showToast = vi.fn()) {
    stubServer();
    const iframe = document.createElement("iframe");
    const members = [member("a"), member("b")];
    registerPreviewStandIn(members[0]!.element, iframe, "00000000000000aa:1");
    registerPreviewStandIn(members[1]!.element, iframe, "00000000000000aa:2");
    const mounted = await mountGroupCommits(async () => {}, showToast);
    await mounted.commits().groupSelection(members);
    await mounted.unmount();
    const wrap = vi.mocked(fetch).mock.calls.find(([url]) => String(url).includes("wrap-elements"));
    return wrap && JSON.parse(String(wrap[1]?.body));
  }

  it("groups elements where the frame draws them", async () => {
    answer(true);
    expect(await groupTwo()).toMatchObject({
      groupId: "Group 2",
      bbox: { left: 300, top: 300, width: 580, height: 280 },
      rebases: [
        { left: 0, top: 0 },
        { left: 340, top: 120 },
      ],
    });
  });

  it("writes nothing when the frame does not say where they are", async () => {
    answer(false);
    const showToast = vi.fn();
    expect(await groupTwo(showToast)).toBeUndefined();
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining("Can't group"), "error");
  });
});
