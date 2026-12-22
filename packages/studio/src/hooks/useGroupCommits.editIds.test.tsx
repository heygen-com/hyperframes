// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { claimIdsSeenByFlush } from "../utils/trackedClaim.testUtils";
import { makeSelection } from "./domSelectionTestHarness";
import { useGroupCommits } from "./useGroupCommits";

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
) {
  let commits!: ReturnType<typeof useGroupCommits>;
  function Probe() {
    commits = useGroupCommits({
      activeCompPath: "index.html",
      showToast: vi.fn(),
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
