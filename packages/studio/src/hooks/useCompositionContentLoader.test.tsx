// @vitest-environment happy-dom
import { StrictMode, act, useEffect, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EditingFile } from "../utils/studioHelpers";
import { useCompositionContentLoader } from "./useCompositionContentLoader";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface PendingRequest {
  url: string;
  resolve: (response: Response) => void;
}

const requests = vi.hoisted(() => ({ pending: [] as PendingRequest[] }));
vi.mock("../utils/studioApiFetch", () => ({
  studioApiFetch: (url: string) =>
    new Promise<Response>((resolve) => {
      requests.pending.push({ url, resolve });
    }),
}));

let root: Root | null = null;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  requests.pending.length = 0;
});

function mountLoader(projectId: string, selectOnMount?: string) {
  let current: EditingFile | null = null;
  const setEditingFile = vi.fn((next: React.SetStateAction<EditingFile | null>) => {
    current = typeof next === "function" ? next(current) : next;
  });
  const setActiveCompPath = vi.fn();
  const showToast = vi.fn();
  let select: (comp: string) => void = () => {};
  function Probe({ id }: { id: string }) {
    select = useCompositionContentLoader({
      projectId: id,
      setEditingFile,
      setActiveCompPath,
      showToast,
    });
    // As useAutoOpenRootComposition does, open once: StrictMode's second effect run must not retry.
    const opened = useRef(false);
    useEffect(() => {
      if (!selectOnMount || opened.current) return;
      opened.current = true;
      select(selectOnMount);
    }, []);
    return null;
  }
  root = createRoot(document.createElement("div"));
  const tree = <Probe id={projectId} />;
  act(() => root?.render(selectOnMount ? <StrictMode>{tree}</StrictMode> : tree));
  return {
    current: () => current,
    setEditingFile,
    showToast,
    select: (comp: string) => select(comp),
    switchProject: (id: string) => act(() => root?.render(<Probe id={id} />)),
  };
}

function requestFor(comp: string): PendingRequest {
  const request = requests.pending.find((r) => r.url.endsWith(`/files/${comp}`));
  if (!request) throw new Error(`no request for ${comp}`);
  return request;
}

async function respond(comp: string, response: Response) {
  await act(async () => {
    requestFor(comp).resolve(response);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const ok = (content: string) => new Response(JSON.stringify({ content }), { status: 200 });

describe("useCompositionContentLoader", () => {
  it("does not replace a newer save while the composition loads", async () => {
    const loader = mountLoader("p");
    loader.select("index.html");
    const saved = { path: "index.html", content: '<img src="sun.png">' };
    loader.setEditingFile(saved);
    await respond("index.html", ok("<main>old</main>"));
    expect(loader.current()).toEqual(saved);
  });

  it("loads the selected composition's content", async () => {
    const loader = mountLoader("p");
    loader.select("index.html");
    await respond("index.html", ok("<main>index</main>"));
    expect(loader.current()).toEqual({
      path: "index.html",
      content: "<main>index</main>",
    });
  });

  it("ignores a superseded load that resolves after the latest one", async () => {
    const loader = mountLoader("p");
    loader.select("groups.html");
    loader.select("index.html");
    await respond("index.html", ok("<main>index</main>"));
    await respond("groups.html", ok("<main>groups</main>"));
    expect(loader.current()).toEqual({
      path: "index.html",
      content: "<main>index</main>",
    });
  });

  it("does not toast for a superseded load that fails", async () => {
    const loader = mountLoader("p");
    loader.select("groups.html");
    loader.select("index.html");
    await respond("index.html", ok("<main>index</main>"));
    await respond("groups.html", new Response(null, { status: 500 }));
    expect(loader.showToast).not.toHaveBeenCalled();
  });

  it("still toasts when the latest load fails", async () => {
    const loader = mountLoader("p");
    loader.select("index.html");
    await respond("index.html", new Response(null, { status: 500 }));
    expect(loader.showToast).toHaveBeenCalledWith("Failed to load index.html (500)", "error");
  });

  it("ignores a load that resolves after the project changes", async () => {
    const loader = mountLoader("p");
    loader.select("index.html");
    loader.switchProject("q");
    await respond("index.html", ok("<main>old project</main>"));
    expect(loader.current()).toEqual({ path: "index.html", content: null });
  });

  it("keeps a load started while mounting under StrictMode", async () => {
    const loader = mountLoader("p", "index.html");
    await respond("index.html", ok("<main>index</main>"));
    expect(loader.current()).toEqual({
      path: "index.html",
      content: "<main>index</main>",
    });
  });

  it("ignores a load that resolves after unmount", async () => {
    const loader = mountLoader("p");
    loader.select("index.html");
    act(() => root?.unmount());
    root = null;
    await respond("index.html", ok("<main>late</main>"));
    expect(loader.current()).toEqual({ path: "index.html", content: null });
  });
});
