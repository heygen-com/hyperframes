import assert from "node:assert/strict";

import { launchBrowser } from "../perf/runner.js";
import { startServer } from "../perf/server.js";

const server = startServer();
const browser = await launchBrowser({ autoplay: "gesture" });

type Player = HTMLElement & {
  play: () => void;
  paused: boolean;
  _audioOwner: string;
  _parentMedia: { el: HTMLMediaElement }[];
};

declare global {
  interface Window {
    __frameMessages: string[];
  }
}

async function copiesOf(fixture: string) {
  const page = await browser.newPage();
  await page.evaluateOnNewDocument(() => {
    window.__frameMessages = [];
    addEventListener("message", (e) => {
      if (e.origin === location.origin || e.origin === "null")
        window.__frameMessages.push(String(e.data?.type ?? e.data));
    });
  });
  await page.goto(`${server.origin}/host.html?fixture=${fixture}`, {
    waitUntil: "domcontentloaded",
  });
  await page.waitForFunction(() => window.__playerReady || window.__playerError, {
    timeout: 60_000,
  });
  await page.evaluate(() => {
    const player = document.getElementById("player")!;
    player.removeAttribute("muted");
    window.__playerReady = false;
    player.setAttribute("sandbox-origin", "opaque");
  });
  await page.waitForFunction(() => window.__playerReady || window.__playerError, {
    timeout: 60_000,
  });
  await page.evaluate(() => (document.getElementById("player") as Player).play());
  await page
    .waitForFunction(() => (document.getElementById("player") as Player)._audioOwner === "parent", {
      timeout: 30_000,
    })
    .catch(async (cause) => {
      const state = await page.evaluate(() => {
        const player = document.getElementById("player") as Player;
        return {
          playerError: window.__playerError ?? null,
          owner: player._audioOwner ?? null,
          paused: player.paused,
          muted: player.hasAttribute("muted"),
          parentMedia: player._parentMedia?.length ?? null,
          frameMessages: [...new Set(window.__frameMessages)],
        };
      });
      throw new Error(`${fixture}: the sound never moved to the page: ${JSON.stringify(state)}`, {
        cause,
      });
    });
  const copies = await page.evaluate(() =>
    (document.getElementById("player") as Player)._parentMedia.map((m) => m.el.src),
  );
  await page.close();
  return copies;
}

try {
  assert.deepEqual(
    await copiesOf("sealed-audio"),
    [`${server.origin}/fixtures/sealed-audio/tone.m4a`],
    "a sealed player loaded by src copies its film's sound into the page when the frame may not start it",
  );
  assert.deepEqual(
    await copiesOf("sealed-audio-bare"),
    [`${server.origin}/fixtures/sealed-audio-bare/tone.m4a`],
    "a film without the runtime, shown sealed as srcdoc, still has its sound copied once",
  );
  console.log("[sealed-audio] a refused sealed frame's sound plays from a copy in the page");
} finally {
  await browser.close();
  await server.stop();
}
