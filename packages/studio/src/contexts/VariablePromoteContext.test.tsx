// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import type { Composition } from "@hyperframes/sdk";
import type { DomEditSelection } from "../components/editor/domEditingTypes";
import {
  VariablePromoteProvider,
  useVariablePromoteChannel,
  type ChannelPromote,
} from "./VariablePromoteContext";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("VariablePromoteProvider save failures", () => {
  function mount(bound: boolean) {
    const snapshot = {
      attributes: bound ? { "data-var-text": "caption" } : { id: "box" },
      inlineStyles: {},
      text: "",
      children: [],
    };
    const session = {
      getElement: vi.fn().mockReturnValue(snapshot),
      getVariableDeclarations: vi
        .fn()
        .mockReturnValue(bound ? [{ id: "caption", type: "string", default: "Hello" }] : []),
      on: vi.fn().mockReturnValue(() => {}),
    } as unknown as Composition;
    const selection = {
      hfId: "hf-box",
      tagName: "div",
      label: "Box",
      capabilities: { canEditStyles: true },
      computedStyles: { color: "rgb(255, 0, 0)" },
    } as unknown as DomEditSelection;
    const error = new Error("write failed");
    const persist = vi.fn().mockRejectedValue(error);
    const onPersistError = vi.fn();
    let channel: ChannelPromote | null = null;

    function Consumer() {
      channel = useVariablePromoteChannel(
        bound ? { kind: "text" } : { kind: "style", prop: "color" },
      );
      return null;
    }

    const root = createRoot(document.createElement("div"));
    act(() => {
      root.render(
        <VariablePromoteProvider
          session={session}
          selection={selection}
          persist={persist}
          onPersistError={onPersistError}
        >
          <Consumer />
        </VariablePromoteProvider>,
      );
    });
    return { channel: () => channel, root, error, persist, onPersistError };
  }

  it("reports a rejected promote instead of leaving an unhandled promise", async () => {
    const { channel, root, error, persist, onPersistError } = mount(false);
    act(() => channel()?.promote());
    await act(async () => {
      await Promise.resolve();
    });

    expect(persist).toHaveBeenCalledOnce();
    expect(onPersistError).toHaveBeenCalledWith(error);
    act(() => root.unmount());
  });

  it("answers a bound text field when its save lands or is refused", async () => {
    const { channel, root, error, persist, onPersistError } = mount(true);
    const saving = Promise.withResolvers<boolean>();
    persist.mockReturnValueOnce(saving.promise);
    const answer = channel()?.setDefault("New caption");
    saving.resolve(true);
    await expect(answer).resolves.toBe(true);
    await expect(channel()?.setDefault("Other caption")).resolves.toBe(false);
    expect(onPersistError).toHaveBeenCalledExactlyOnceWith(error);
    act(() => root.unmount());
  });
});
