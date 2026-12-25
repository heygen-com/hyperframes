import { describe, expect, it } from "vitest";
import { lintHyperframeHtml } from "@hyperframes/lint";
import { parseAudioElements } from "@hyperframes/engine";
import { readMasterFxChain } from "@hyperframes/core/audio-groups";
import { parseHTML } from "linkedom";

const BAD = `data-fx-chain='{"version":1,"nodes":[{"type":"sparkle"}]}'`;
const TIMED = `data-start="0" data-duration="4"`;
const film = (body: string, root = "") =>
  `<html><body><div id="root" data-composition-id="main" data-width="640" data-height="360" ${TIMED} ${root}>${body}</div></body></html>`;

describe("the check calls an unreadable audio attribute an error where the export reads it", () => {
  it.each([
    ["a sound", `<audio id="a" src="a.mp3" ${TIMED} ${BAD}></audio>`],
    ["a sound with a source child", `<audio id="a" ${TIMED} ${BAD}><source src="a.mp3"></audio>`],
    [
      "an audible video",
      `<video id="a" src="a.mp4" data-has-audio="true" ${TIMED} ${BAD}></video>`,
    ],
    [
      "a group with a sound in it",
      `<hf-audio-group id="g" ${BAD}></hf-audio-group><audio id="a" src="a.mp3" data-audio-group="g" ${TIMED}></audio>`,
    ],
    [
      "a sound after a hidden box",
      `<div data-hidden></div><audio id="a" src="a.mp3" ${TIMED} ${BAD}></audio>`,
    ],
    [
      "a sound after a hidden picture",
      `<img data-hidden src="a.png"><audio id="a" src="a.mp3" ${TIMED} ${BAD}></audio>`,
    ],
    ["a sound without an id", `<audio src="a.mp3" ${TIMED} ${BAD}></audio>`],
    ["a sound without a file", `<audio id="a" ${TIMED} ${BAD}></audio>`],
    ["a hidden sound", `<audio id="a" src="a.mp3" data-hidden ${TIMED} ${BAD}></audio>`],
    [
      "a sound in a hidden box",
      `<div data-hidden><audio id="a" src="a.mp3" ${TIMED} ${BAD}></audio></div>`,
    ],
    [
      "a sound of no length",
      `<audio id="a" src="a.mp3" data-start="1" data-duration="0" ${BAD}></audio>`,
    ],
    [
      "a sound that ends before it starts",
      `<audio id="a" src="a.mp3" data-start="3" data-end="1" ${BAD}></audio>`,
    ],
    ["a muted video", `<video id="a" src="a.mp4" muted ${TIMED} ${BAD}></video>`],
    [
      "a muted video that claims sound",
      `<video id="a" src="a.mp4" muted data-has-audio="true" ${TIMED} ${BAD}></video>`,
    ],
    [
      "a video without sound",
      `<video id="a" src="a.mp4" data-has-audio="false" ${TIMED} ${BAD}></video>`,
    ],
    [
      "a sound in a hidden group",
      `<hf-audio-group id="g" data-hidden></hf-audio-group><audio id="a" src="a.mp3" data-audio-group="g" ${TIMED} ${BAD}></audio>`,
    ],
    ["an empty group", `<hf-audio-group id="g" ${BAD}></hf-audio-group>`],
    [
      "a group with only a hidden sound",
      `<hf-audio-group id="g" ${BAD}></hf-audio-group><audio id="a" src="a.mp3" data-hidden data-audio-group="g" ${TIMED}></audio>`,
    ],
    ["a box", `<div id="a" ${BAD}></div>`],
  ])("%s", async (_what, body) => {
    const read = parseAudioElements(film(body)).some(
      (track) => track.fxChain || track.groupFxChain,
    );
    const { findings } = await lintHyperframeHtml(film(body));
    const found = findings.filter((finding) => finding.code === "audio_attribute_unreadable");
    expect(found.map(({ severity }) => severity)).toEqual([read ? "error" : "warning"]);
  });

  it.each([
    ["the film's root", film("", BAD)],
    ["a composition inside it", film(`<div data-composition-id="sub" ${TIMED} ${BAD}></div>`)],
  ])("%s", async (_what, html) => {
    const read = readMasterFxChain(parseHTML(html).document as unknown as Document);
    const { findings } = await lintHyperframeHtml(html);
    const found = findings.filter((finding) => finding.code === "audio_attribute_unreadable");
    expect(found.map(({ severity }) => severity)).toEqual([read ? "error" : "warning"]);
  });
});
