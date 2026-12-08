// A run's work begun on a channel kit: the clip is read against the base library for its words and shape, the kit is
// chosen, and the work begins again on the kit's own library, keeping the transcript the first reading paid for.
import { join } from "node:path";
import type { Asker } from "./ask.js";
import { fetchChannels } from "./channelFetch.js";
import { type Kit, KIT_FILE, channelsIn, chooseKit, kitAsker, kitLibrary } from "./kit.js";
import { shapeOf } from "./library.js";
import { Work } from "./work.js";

/** Where a project's kit library is laid out, beside the library the card placed. */
const KIT_LIBRARY = join(".hyperframes", "effects-kit");

export async function kitWork(given: {
  dir: string;
  project: string;
  base: string;
  channels: string;
  clip: string;
  runId: string;
  asker: Asker;
  onStatus?: (message: string) => void;
  /** What the person asked for: only a request for pictures lets a photo or clip graphic be borrowed. */
  note?: string;
}): Promise<{ work: Work; kit: Kit }> {
  const state = { project: given.project, clip: given.clip, run_id: given.runId };
  const first = await Work.create(given.dir, { ...state, library: given.base }, given.onStatus);
  const channels = channelsIn(given.channels);
  const chosen = await (async () => {
    const [clip, words] = [await first.clip(), await first.words()];
    return chooseKit(
      channels,
      { shape: shapeOf(clip), speech: words.length > 0 },
      words,
      kitAsker(given.asker, given.runId, first.dir),
      given.note ?? "",
    );
  })().finally(() => first.close());
  await fetchChannels(given.channels, channels, chosen, given.onStatus);
  const library = kitLibrary(given.base, chosen, join(given.project, KIT_LIBRARY));
  const style = chosen.captions?.id;
  const work = await Work.create(
    given.dir,
    { ...state, library, ...(style ? { style } : {}) },
    given.onStatus,
  );
  await work.write(KIT_FILE, JSON.stringify(chosen.kit));
  return { work, kit: chosen.kit };
}
