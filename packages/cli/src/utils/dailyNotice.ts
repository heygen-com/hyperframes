import { dirname, join } from "node:path";
import { CONFIG_PATH } from "../telemetry/config.js";
import { readRecordFile, writeRecordFile } from "./recordFile.js";

const NOTICE_INTERVAL_MS = 24 * 60 * 60 * 1000;

const isTime = (value: unknown): value is number => Number.isFinite(value);

/** Shown within the last day. A time ahead of the clock is not trusted, so it reads as stale. */
const recent = (at: number, now: number) => at <= now && now - at < NOTICE_INTERVAL_MS;

/** True at most once a day per project for this kind of notice, recorded in `<kind>-notice.json`. */
export function claimDailyNotice(kind: string, project: string, now = Date.now()): boolean {
  const noticeFile = join(dirname(CONFIG_PATH), `${kind}-notice.json`);
  const shown = readRecordFile(noticeFile, isTime);
  if (recent(shown[project] ?? 0, now)) return false;
  const kept = Object.entries(shown).filter(([, at]) => recent(at, now));
  return writeRecordFile(noticeFile, Object.fromEntries([...kept, [project, now]]));
}
