import { afterEach, expect, it } from "vitest";
import { answerEditingConnects } from "./editingAgent";
import { installMarkedEditingAgent, parentTaking } from "./editingAgent.test-helpers";

// The handshake every published release from 0.9.54 to 0.9.104 speaks, written out as those releases send it:
// editors pin a release, and pages load whichever runtime their link names, so both sides must keep meeting.
const RELEASED_CONNECT = { source: "hf-parent", type: "editing-connect", v: 1 };
const RELEASED_PORT = { source: "hf-preview", type: "editing-port", v: 1 };

const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

// fails without the fix: the runtime offered its port only at load, which no released editor listens for.
it("serves a released editor's connect on this runtime, and answers its requests", async () => {
  const { parent, offers, ports } = parentTaking();
  closers.push(installMarkedEditingAgent().dispose, answerEditingConnects(parent));
  window.dispatchEvent(new MessageEvent("message", { source: parent, data: RELEASED_CONNECT }));
  expect(offers).toEqual([RELEASED_PORT]);
  const port = ports[0]!;
  closers.push(() => port.close());
  const reply = new Promise((resolve) => (port.onmessage = (event) => resolve(event.data)));
  port.postMessage({ v: 1, id: 1, kind: "hello", params: {} });
  await expect(reply).resolves.toMatchObject({ v: 1, id: 1, ok: true });
});

it("answers no connect from a window other than its parent", () => {
  const { parent, offers } = parentTaking();
  closers.push(installMarkedEditingAgent().dispose, answerEditingConnects(parent));
  window.dispatchEvent(new MessageEvent("message", { source: window, data: RELEASED_CONNECT }));
  expect(offers).toEqual([]);
});
