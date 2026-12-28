import { afterEach, expect, it, vi } from "vitest";
import { projectScopedUrl } from "./previewProjects";

afterEach(() => vi.unstubAllGlobals());

it("scopes server-wide calls and event streams only in the project picker", () => {
  vi.stubGlobal("location", new URL("http://localhost/#project/Film%20%26%20TV?tab=edit"));
  expect(projectScopedUrl("/api/events")).toBe("/api/events");
  vi.stubGlobal("document", { querySelector: () => ({ getAttribute: () => "1" }) });
  for (const path of [
    "/api/events",
    "/api/share/bootstrap",
    "/api/registry/blocks",
    "/api/render/job/progress",
    "/api/media-jobs/id/progress",
  ]) {
    expect(projectScopedUrl(path)).toBe(path + "?project=Film%20%26%20TV");
  }
  expect(projectScopedUrl("/api/open-in-desktop?a=1")).toBe(
    "/api/open-in-desktop?a=1&project=Film%20%26%20TV",
  );
  for (const path of [
    "/api/projects",
    "/api/projects/other/files/index.html",
    "https://example.com/api/share",
  ]) {
    expect(projectScopedUrl(path)).toBe(path);
  }
  location.hash = "#projects";
  expect(projectScopedUrl("/api/events")).toBe("/api/events");
});
