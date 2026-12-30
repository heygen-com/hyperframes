import { allowPortStandInsForTests } from "./src/runtime/runtimePort";

Object.defineProperty(navigator, "userAgent", {
  configurable: true,
  get: () =>
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36",
});

allowPortStandInsForTests();

// The runtime reads the browser's own readyState, past what a page redefined on a video. A test's stand-in on the
// video counts as the browser's; `browserReadyState` sets the two apart.
const standInOf = (el: HTMLMediaElement): number | undefined => {
  const standIn = Object.getOwnPropertyDescriptor(el, "readyState");
  return standIn?.get ? standIn.get.call(el) : standIn?.value;
};
if (typeof HTMLMediaElement !== "undefined") {
  const { prototype } = HTMLMediaElement;
  const own = Object.getOwnPropertyDescriptor(prototype, "readyState")!;
  Object.defineProperty(prototype, "readyState", {
    ...own,
    get(this: HTMLMediaElement & { browserReadyState?: number }) {
      return this.browserReadyState ?? standInOf(this) ?? own.get!.call(this);
    },
  });
}
