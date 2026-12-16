// @vitest-environment happy-dom

import React, { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { AuroraPill, AuroraPillLink } from "../../ui";
import { DesktopInstallPill } from "../desktop-card/DesktopInstallPill";
import { cleanupMounted, mountHost, trackedRoot } from "./mountHost.testHelpers";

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

// fails without the fix: the pill was only a button, so a pill that goes somewhere lost open-in-new-tab and copy-link.
it("a pill that goes somewhere is a real link with the pill's face and words to shine", () => {
  const host = mountHost(
    <AuroraPillLink href="/download?src=menu" className="extra" shine="Install">
      Install
    </AuroraPillLink>,
  );
  const link = host.querySelector("a")!;
  expect(host.querySelector("button")).toBeNull();
  expect(link.getAttribute("href")).toBe("/download?src=menu");
  expect(link.className.split(" ")).toEqual(["hf-trim", "hf-aurora", "extra"]);
  expect(link.querySelector(".hf-trim-shine")?.textContent).toBe("Install");
});

it("a link marked unavailable is still named a link, and says it is unavailable", () => {
  const link = mountHost(
    <AuroraPillLink href="/download" aria-disabled>
      Install
    </AuroraPillLink>,
  ).querySelector("a")!;
  expect(link.getAttribute("role")).toBe("link");
  expect(link.getAttribute("aria-disabled")).toBe("true");
});

it("a link marked unavailable has no address and runs no handler of its host's", () => {
  const pressed = vi.fn();
  const host = mountHost(
    <AuroraPillLink
      href="/download"
      aria-disabled="true"
      onClick={pressed}
      onClickCapture={pressed}
      onAuxClick={pressed}
      onKeyDown={pressed}
      onKeyUp={pressed}
    >
      Install
    </AuroraPillLink>,
  );
  const link = host.querySelector("a")!;
  expect(link.hasAttribute("href")).toBe(false);
  act(() => {
    link.click();
    link.dispatchEvent(new MouseEvent("auxclick", { bubbles: true, button: 1 }));
    link.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Enter" }));
    link.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, key: "Enter" }));
  });
  expect(pressed).not.toHaveBeenCalled();
});

it("a link that turns unavailable and back keeps nothing of the unavailable state", () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = trackedRoot(host);
  const pressed = vi.fn((event: React.MouseEvent) => event.preventDefault());
  const pill = (off: boolean) => (
    <AuroraPillLink href="/download" aria-disabled={off || undefined} onClick={pressed}>
      Install
    </AuroraPillLink>
  );
  act(() => root.render(pill(true)));
  const link = host.querySelector("a")!;
  act(() => link.click());
  act(() => root.render(pill(false)));
  expect(link.getAttribute("href")).toBe("/download");
  expect(link.hasAttribute("role")).toBe(false);
  act(() => link.click());
  expect(pressed).toHaveBeenCalledTimes(1);
  host.remove();
});

it("an available link keeps its address and its host's click", () => {
  const pressed = vi.fn((event: React.MouseEvent) => event.preventDefault());
  const link = mountHost(
    <AuroraPillLink href="/download" onClick={pressed}>
      Install
    </AuroraPillLink>,
  ).querySelector("a")!;
  expect(link.getAttribute("href")).toBe("/download");
  act(() => link.click());
  expect(pressed).toHaveBeenCalledTimes(1);
});

// fails without the fix: a new ref wrapper each render reattached a host's ref when only the words changed.
it("a host's ref stays attached while only the pill's words change", () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = trackedRoot(host);
  const gone = vi.fn();
  const attach = vi.fn(() => gone);
  act(() =>
    root.render(
      <AuroraPillLink href="/download" ref={attach}>
        Install
      </AuroraPillLink>,
    ),
  );
  act(() =>
    root.render(
      <AuroraPillLink href="/download" ref={attach}>
        Installing
      </AuroraPillLink>,
    ),
  );
  expect(attach).toHaveBeenCalledTimes(1);
  expect(gone).not.toHaveBeenCalled();
  host.remove();
});

// fails without the fix: a hover's crackle kept drawing after reduced motion was turned on mid-hover.
it("turning on reduced motion during a hover stops its crackle", () => {
  const heard = new Set<() => void>();
  const motion = {
    matches: false,
    addEventListener: (_: string, hear: () => void) => heard.add(hear),
    removeEventListener: (_: string, hear: () => void) => heard.delete(hear),
  };
  const real = window.matchMedia;
  window.matchMedia = (() => motion) as unknown as typeof window.matchMedia;
  const started = vi.spyOn(window, "setInterval");
  const stopped = vi.spyOn(window, "clearInterval");
  try {
    const link = mountHost(<AuroraPillLink href="/download">Install</AuroraPillLink>).querySelector(
      "a",
    )!;
    link.dispatchEvent(new MouseEvent("mouseenter"));
    const crackle = started.mock.results.at(-1)?.value;
    expect(crackle).toBeDefined();
    motion.matches = true;
    heard.forEach((hear) => hear());
    expect(stopped).toHaveBeenLastCalledWith(crackle);
  } finally {
    window.matchMedia = real;
    started.mockRestore();
    stopped.mockRestore();
  }
});

// fails without the fix: the pill's ref wrapper dropped a React 19 callback ref's cleanup.
it("a callback ref's cleanup runs when the link goes, as React 19 promises", () => {
  const gone = vi.fn();
  const seen: (HTMLAnchorElement | null)[] = [];
  mountHost(
    <AuroraPillLink
      href="/download"
      ref={(node) => {
        seen.push(node);
        return gone;
      }}
    >
      Install
    </AuroraPillLink>,
  );
  cleanupMounted();
  expect(gone).toHaveBeenCalledTimes(1);
  expect(seen).not.toContain(null);
});
