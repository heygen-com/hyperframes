#!/usr/bin/env node
// Turns a DJI .SRT flight log into the `samples` string of flight-data-overlay.
import { readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const METRES_PER_DEGREE = 111320;

function field(body, name) {
  const match = body.match(new RegExp(`\\b${name}\\s*:\\s*(-?\\d+(?:\\.\\d+)?)`));
  return match ? Number(match[1]) : NaN;
}

function parseCues(text) {
  // With a capture group, split alternates start times and cue bodies.
  const parts = text.replace(/<\/?font[^>]*>/g, "").split(/(\d+:\d\d:\d\d[,.]\d+)\s*-->/);
  const cues = [];
  for (let i = 1; i < parts.length; i += 2) {
    const [h, m, s] = parts[i].replace(",", ".").split(":").map(Number);
    const body = parts[i + 1];
    const height = field(body, "rel_alt");
    if (!Number.isFinite(height)) continue;
    cues.push({
      time: h * 3600 + m * 60 + s,
      height,
      lat: field(body, "latitude"),
      // Some DJI models write "longtitude".
      lon: field(body, "longt?itude"),
    });
  }
  return cues;
}

function thin(cues, every) {
  let next = 0;
  return cues.filter((cue, i) => {
    const due = cue.time >= next - 1e-9;
    if (due) next = (Math.floor(cue.time / every + 1e-9) + 1) * every;
    return due || i === cues.length - 1;
  });
}

const hasFix = ({ lat, lon }) =>
  Number.isFinite(lat) && Number.isFinite(lon) && !(lat === 0 && lon === 0);

const round = (value, places) => Math.round(value * 10 ** places) / 10 ** places;

export function srtToSamples(text, { every = 0.5, from = 0, to = Infinity } = {}) {
  if (!(every > 0)) throw new Error("every must be a number greater than 0.");
  if (!(from < to)) throw new Error("from must be a number less than to.");
  const cues = parseCues(text);
  if (cues.length === 0) {
    throw new Error(
      "No rel_alt values found. This reads the bracketed .SRT format DJI drones write next to the video.",
    );
  }
  const ranged = cues.filter((cue) => cue.time >= from && cue.time <= to);
  if (ranged.length === 0) throw new Error(`No samples between ${from} and ${to} seconds.`);
  const kept = thin(ranged, every);
  const origin = kept[0];
  const positioned = kept.every(hasFix);
  const cosLat = Math.cos((origin.lat * Math.PI) / 180);

  // Only offsets leave this function: no coordinate, date or absolute altitude.
  return kept
    .map((cue) => {
      const row = [round(cue.time, 2), round(cue.height, 1)];
      if (positioned) {
        row.push(
          round((cue.lon - origin.lon) * METRES_PER_DEGREE * cosLat, 1),
          round((cue.lat - origin.lat) * METRES_PER_DEGREE, 1),
        );
      }
      return row.join(",");
    })
    .join(";");
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    const { values, positionals } = parseArgs({
      options: {
        every: { type: "string", default: "0.5" },
        from: { type: "string", default: "0" },
        to: { type: "string", default: "Infinity" },
      },
      allowPositionals: true,
    });
    if (positionals.length !== 1) {
      throw new Error(
        "Usage: node srt-to-samples.mjs DJI_0001.SRT [--every 0.5] [--from 12] [--to 20]",
      );
    }
    const text = readFileSync(positionals[0], "utf8");
    const { every, from, to } = values;
    console.log(srtToSamples(text, { every: Number(every), from: Number(from), to: Number(to) }));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
