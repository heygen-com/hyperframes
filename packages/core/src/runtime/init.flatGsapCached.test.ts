import gsap from "gsap";
import { afterEach, describe, expect, it } from "vitest";
import { installFlatGsapTransforms } from "./init";

describe("installFlatGsapTransforms with pre-parsed elements", () => {
  afterEach(() => {
    document.body.innerHTML = "";
    delete (window as { gsap?: unknown }).gsap;
    gsap.config({ force3D: "auto" });
  });

  it("draws a fromTo() element in 2D mid-tween when built before the runtime ran", () => {
    const box = document.createElement("div");
    document.body.appendChild(box);
    window.gsap = gsap as unknown as typeof window.gsap;
    const tl = gsap
      .timeline({ paused: true })
      .fromTo(box, { x: -200 }, { x: 0, duration: 2, ease: "none" }, 0);

    installFlatGsapTransforms();
    tl.time(1);

    expect(box.style.transform).toBe("translate(-100px, 0px)");
  });

  it("flattens a pre-parsed element inside an open shadow root", () => {
    const host = document.createElement("div");
    const shadow = host.attachShadow({ mode: "open" });
    const box = document.createElement("div");
    shadow.appendChild(box);
    document.body.appendChild(host);
    window.gsap = gsap as unknown as typeof window.gsap;
    const tl = gsap
      .timeline({ paused: true })
      .fromTo(box, { x: -200 }, { x: 0, duration: 2, ease: "none" }, 0);

    installFlatGsapTransforms();
    tl.time(1);

    expect(box.style.transform).toBe("translate(-100px, 0px)");
  });

  it("keeps an element's explicit force3D: true when built before the runtime ran", () => {
    const box = document.createElement("div");
    document.body.appendChild(box);
    window.gsap = gsap as unknown as typeof window.gsap;
    const tl = gsap
      .timeline({ paused: true })
      .fromTo(box, { x: -200, force3D: true }, { x: 0, duration: 2, ease: "none" }, 0);

    installFlatGsapTransforms();
    tl.time(1);

    expect(box.style.transform).toBe("translate3d(-100px, 0px, 0px)");
  });
});
