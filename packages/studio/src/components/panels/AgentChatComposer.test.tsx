// @vitest-environment happy-dom

import React, { act } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { cleanupMounted, mountHost } from "../ui/mountHost.testHelpers";
import { AgentChatComposer, type AgentChatComposerProps } from "./AgentChatComposer";

afterEach(cleanupMounted);

function props(over: Partial<AgentChatComposerProps> = {}): AgentChatComposerProps {
  return {
    value: "",
    onChange: () => undefined,
    onSubmit: () => undefined,
    onStop: () => undefined,
    running: false,
    think: false,
    onThink: () => undefined,
    deepSearch: false,
    onDeepSearch: () => undefined,
    canClear: false,
    onClear: () => undefined,
    onNotice: () => undefined,
    ...over,
  };
}

describe("AgentChatComposer", () => {
  it("keeps the send field and expands Think and Deep Search on focus", () => {
    const host = mountHost(<AgentChatComposer {...props()} />);
    const field = host.querySelector('input[aria-label="Ask for an edit"]');
    const form = host.querySelector("form");
    if (!(field instanceof HTMLInputElement) || !(form instanceof HTMLFormElement)) {
      throw new Error("composer field missing");
    }
    expect(host.querySelector('button[aria-label="Send"]')).not.toBeNull();
    expect(host.querySelector('button[aria-label="Attach file"]')).not.toBeNull();
    expect(host.querySelector('button[aria-label="Voice input"]')).not.toBeNull();
    expect(form.hasAttribute("data-expanded")).toBe(false);
    act(() => field.focus());
    expect(form.hasAttribute("data-expanded")).toBe(true);
    expect(host.querySelector('button[aria-label="Think"]')).not.toBeNull();
    expect(host.querySelector('button[aria-label="Deep Search"]')).not.toBeNull();
  });

  it("hides the cycling prompt once the field has text", () => {
    const host = mountHost(<AgentChatComposer {...props({ value: "hello" })} />);
    expect(host.querySelector('[data-placeholder="hidden"]')).not.toBeNull();
  });

  it("shows a stop control while a turn is running", () => {
    const host = mountHost(<AgentChatComposer {...props({ running: true })} />);
    expect(host.querySelector('button[aria-label="Stop"]')).not.toBeNull();
    expect(host.querySelector('button[aria-label="Send"]')).toBeNull();
  });
});
