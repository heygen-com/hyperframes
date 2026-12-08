// A channels folder may ship with only its index: each channel's components then come as one archive, fetched the
// first time a kit uses that channel and checked against the sha256 its channels.json names.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Channel, Chosen } from "./kit.js";

const run = promisify(execFile);
const FETCHED = ".fetched";

export async function fetchChannels(
  dir: string,
  channels: Channel[],
  chosen: Chosen,
  say: (message: string) => void = () => undefined,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const used = new Set([chosen.kit.main.id, ...Object.values(chosen.kit.of)]);
  const missing = channels.filter(
    (c) => used.has(c.id) && c.archive && !existsSync(join(dir, FETCHED, c.archive.sha256)),
  );
  if (!missing.length) return;
  say(`Downloading the graphics of ${missing.map((c) => c.name).join(", ")}`);
  await Promise.all(missing.map((c) => fetchOne(dir, c, fetchImpl)));
}

async function fetchOne(dir: string, channel: Channel, fetchImpl: typeof fetch): Promise<void> {
  const { url, sha256 } = channel.archive!;
  const res = await fetchImpl(url);
  if (!res.ok)
    throw new Error(`Couldn't download ${channel.name}'s graphics (HTTP ${res.status}).`);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (createHash("sha256").update(bytes).digest("hex") !== sha256)
    throw new Error(
      `${channel.name}'s graphics did not match their checksum; nothing was unpacked.`,
    );
  const tmp = mkdtempSync(join(tmpdir(), "hf-channel-"));
  try {
    const file = join(tmp, "channel.tar.gz");
    writeFileSync(file, bytes);
    await run("tar", ["-xzf", file, "-C", dir]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  mkdirSync(join(dir, FETCHED), { recursive: true });
  writeFileSync(join(dir, FETCHED, sha256), url);
}
