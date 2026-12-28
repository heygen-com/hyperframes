// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { PreviewProjects } from "./PreviewProjects";

afterEach(() => vi.unstubAllGlobals());

async function picker(response: Response) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const fetch = vi.fn(async () => response);
  vi.stubGlobal("fetch", fetch);
  const host = document.createElement("div");
  const root = createRoot(host);
  await act(async () => root.render(<PreviewProjects />));
  expect(fetch).toHaveBeenCalledExactlyOnceWith("/api/projects", expect.anything());
  const copy = {
    text: host.textContent,
    links: Array.from(host.querySelectorAll("a"), (a) => a.getAttribute("href")),
  };
  act(() => root.unmount());
  return copy;
}

it("shows an empty folder and a failed listing separately", async () => {
  expect((await picker(Response.json({ projects: [] }))).text).toContain("No projects found");
  expect((await picker(new Response(null, { status: 500 }))).text).toContain(
    "Could not load projects",
  );
});

it("links to each project without fetching any project details", async () => {
  const page = await picker(Response.json({ projects: [{ id: "Film #1" }, { id: "Scene 2" }] }));
  expect(page.links).toEqual(["#project/Film%20%231", "#project/Scene%202"]);
});
