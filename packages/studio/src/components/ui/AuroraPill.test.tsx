// @vitest-environment happy-dom

import React from "react";
import { afterEach, expect, it } from "vitest";
import { AuroraPill } from "../../ui";
import { DesktopInstallPill } from "../desktop-card/DesktopInstallPill";
import { cleanupMounted, mountHost } from "./mountHost.testHelpers";

afterEach(cleanupMounted);

// fails without the fix: the pill was only the app offer's own button, so no other button could wear it.
it("any button wears the aurora pill from the ui entry, with its own face, props and words to shine", () => {
  const host = mountHost(
    <AuroraPill
      className="extra"
      aria-label="Export the video"
      data-testid="export"
      disabled
      shine="Export"
    >
      <svg data-icon="" />
      Export
    </AuroraPill>,
  );
  const button = host.querySelector("button")!;
  expect(button.className.split(" ")).toEqual(["hf-trim", "hf-aurora", "extra"]);
  expect(button.type).toBe("button");
  expect(button.getAttribute("aria-label")).toBe("Export the video");
  expect(button.dataset.testid).toBe("export");
  expect(button.disabled).toBe(true);
  expect(button.querySelector(".hf-trim-label svg[data-icon]")).not.toBeNull();
  expect(button.querySelector(".hf-trim-shine")?.textContent).toBe("Export");
});

it("a pill with no words to shine draws no sweep", () => {
  const host = mountHost(<AuroraPill>Update</AuroraPill>);
  expect(host.querySelector(".hf-trim-shine")).toBeNull();
});

it("the app offer's pill keeps its words, title and dialog role", () => {
  const host = mountHost(<DesktopInstallPill open={false} onClick={() => {}} />);
  const button = host.querySelector("button")!;
  expect(button.getAttribute("aria-label")).toBe("Make editing easier");
  expect(button.title).toBe("Get the free HyperFrames desktop app");
  expect(button.getAttribute("aria-haspopup")).toBe("dialog");
  expect(button.dataset.testid).toBe("header-open-in-desktop");
  expect(button.querySelector(".hf-trim-shine")?.textContent).toBe("Make editing easier");
});
