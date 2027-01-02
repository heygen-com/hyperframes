import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

import { srtToSamples } from "./srt-to-samples.mjs";

const html = await readFile(new URL("./flight-data-overlay.html", import.meta.url), "utf8");

const cue = (n, start, lat, lon, height) => `${n}
00:00:${start} --> 00:00:${start}
FrameCnt: ${n} 2026-01-01 12:00:00.384
[iso: 100] [latitude: ${lat}] [longitude: ${lon}] [rel_alt: ${height} abs_alt: 258.889]
`;

const srt = [
  cue(1, "00,000", "0.100000", "0.100000", "2.000"),
  cue(2, "01,000", "0.100100", "0.100000", "5.500"),
  cue(3, "02,000", "0.100100", "0.100200", "9.000"),
].join("\n");

// 0.0001 deg north is 11.132 m; 0.0002 deg east at lat 0.1 is 22.264 m.
const expected = "0,2,0,0;1,5.5,0,11.1;2,9,22.3,11.1";

test("converts cues to seconds, heights and metres east/north", () => {
  assert.equal(srtToSamples(srt), expected);
});

test("keeps absolute coordinates, absolute altitude and date out of the output", () => {
  const out = srtToSamples(srt);
  for (const secret of ["0.100", "258", "2026"]) assert.ok(!out.includes(secret), secret);
});

test("reads the longtitude, CRLF and font-tag variants", () => {
  const variant = srt
    .replaceAll("longitude:", "longtitude :")
    .replaceAll("FrameCnt", '<font size="28">FrameCnt')
    .replaceAll("258.889]", "258.889]</font>")
    .replaceAll("\n", "\r\n");
  assert.equal(srtToSamples(variant), expected);
});

test("drops east/north from every row without a GPS fix", () => {
  const noFix = srt.replace(
    "[latitude: 0.100100] [longitude: 0.100000]",
    "[latitude: 0] [longitude: 0]",
  );
  assert.equal(srtToSamples(noFix), "0,2;1,5.5;2,9");
});

test("rejects a file without rel_alt and a non-positive step", () => {
  assert.throws(() => srtToSamples("1\n00:00:00,000 --> 00:00:01,000\nhello\n"), {
    message:
      "No rel_alt values found. This reads the bracketed .SRT format DJI drones write next to the video.",
  });
  assert.throws(() => srtToSamples(srt, { every: 0 }), /greater than 0/);
});

test("thinning keeps the last cue", () => {
  assert.equal(srtToSamples(srt, { every: 10 }), "0,2,0,0;2,9,22.3,11.1");
});

test("--from and --to keep source times and measure from the first kept cue", () => {
  assert.equal(srtToSamples(srt, { from: 1, to: 2 }), "1,5.5,0,0;2,9,22.3,0");
  assert.throws(() => srtToSamples(srt, { from: 2, to: 1 }), /less than to/);
  assert.throws(() => srtToSamples(srt, { from: 5, to: 9 }), {
    message: "No samples between 5 and 9 seconds.",
  });
});

test("registry-item.json declares the same variables as the html", async () => {
  const item = JSON.parse(await readFile(new URL("./registry-item.json", import.meta.url), "utf8"));
  const declared = html.match(/data-composition-variables='([\s\S]*?)'/)[1];
  assert.deepEqual(item.variables, JSON.parse(declared));
});

// Runs the shipped script against fake DOM and gsap, and returns a seek that
// reports the marker position and live value.
function mount(variables) {
  const nodes = [];
  const element = () => {
    const node = {
      style: { setProperty() {} },
      appendChild() {},
      setAttribute() {},
      querySelector: () => element(),
    };
    nodes.push(node);
    return node;
  };
  let driver;
  let tween;
  const sandbox = {
    document: { getElementById: element, createElement: element, createElementNS: element },
    gsap: {
      set() {},
      timeline: () => ({
        seek() {},
        to(target, options) {
          if (options.onUpdate) [driver, tween] = [target, options];
        },
      }),
    },
    __hyperframes: { getVariables: () => variables },
  };
  sandbox.window = sandbox;
  vm.runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)[1], sandbox);

  const marker = nodes.find((n) => n.className === "fd-marker");
  const value = nodes.find((n) => n.className === "fd-value");
  return (t) => {
    driver.t = Math.min(t, tween.duration);
    tween.onUpdate();
    return [marker.style.top, value.textContent];
  };
}

test("the marker and live value are a pure function of timeline time", () => {
  const drive = mount({});
  const early = drive(3);
  const late = drive(6);
  assert.equal(early[1], "6.4 m");
  assert.equal(late[1], "16.0 m");
  assert.notEqual(early[0], late[0]);
  assert.deepEqual(drive(3), early);
});

test("data longer than the template's 12 s keeps driving the marker", () => {
  const drive = mount({ samples: "0,0;20,40" });
  assert.equal(drive(13)[1], "26.0 m");
  assert.equal(drive(18)[1], "36.0 m");
  assert.notEqual(drive(13)[0], drive(18)[0]);
});
