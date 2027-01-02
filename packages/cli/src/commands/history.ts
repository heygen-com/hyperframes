import { type ArgsDef } from "citty";
import { terminalLines } from "@hyperframes/core";
import { defineCommand } from "../utils/defineCommand.js";
import {
  HISTORY_START,
  HistoryBusyError,
  HistoryIdError,
  HistoryRefusedError,
  isUncopiedMedia,
  type HistoryEntry,
  type HistoryListItem,
  type HistoryResult,
  type HistoryWho,
} from "@hyperframes/studio-server/history";
import type { Example } from "./_examples.js";
import { trackHistoryAction } from "../telemetry/events.js";
import { setCommandExitCode } from "../utils/commandResult.js";
import { unifiedDiff } from "../utils/unifiedDiff.js";
import {
  Refusal,
  endTurn,
  historyDeps,
  lastTurnParts,
  withOwner as withHistoryOwner,
  withReader as withHistoryReader,
  writeTurn,
  type Owner,
  type Reader,
  type Turn,
  type UndoMode,
} from "../utils/historyOwner.js";
import { AmbiguousPreviewServerError } from "../utils/studioSelectionClient.js";
import { withMeta } from "../utils/updateCheck.js";
import { jsonFailure } from "../utils/jsonError.js";
import { pathArg, wordArg } from "../utils/shellArg.js";
import { repeated } from "../utils/repeatedFlag.js";

export const examples: Example[] = [
  [
    "What changed since your last turn, and who changed it",
    "hyperframes history --since mine --who claude",
  ],
  [
    "Label your writes as one entry",
    "hyperframes history begin --who claude --label 'Bigger title'",
  ],
  ["Undo your newest entry after a failed check", "hyperframes history undo --who claude"],
  [
    "Bring one scene back from an earlier entry and keep the rest",
    "hyperframes history restore 1a2b3c4d --path compositions/score.html",
  ],
];

const YOU: HistoryWho = { kind: "person", name: "You" };

/** The project's history for one subcommand, counted by action and by who kept it (preview or this process). */
const withOwner = <T>(
  action: string,
  dir: string | undefined,
  task: (owner: Owner, turn: Turn | null, projectDir: string) => Promise<T>,
) =>
  withHistoryOwner(dir, (owner, turn, projectDir) => {
    trackHistoryAction({ action, via: owner.via });
    return task(owner, turn, projectDir);
  });

const withReader = <T>(
  action: string,
  dir: string | undefined,
  task: (reader: Reader) => Promise<T>,
) =>
  withHistoryReader(dir, (reader) => {
    trackHistoryAction({ action, via: reader.via });
    return task(reader);
  });

/** An agent names itself with --who; without it the caller is the person, even during an agent's turn. */
const whoOf = (name: string | undefined): HistoryWho => (name ? { kind: "agent", name } : YOU);

const short = (id: string) => id.slice(0, 8);

function lastIndex<T>(items: readonly T[], match: (item: T) => boolean): number {
  for (let index = items.length - 1; index >= 0; index -= 1) if (match(items[index]!)) return index;
  return -1;
}

/** An entry id or a unique prefix of one. */
async function latestWrite(owner: Owner, turn: Turn): Promise<number> {
  const entries = await owner.list();
  return entries.reduce((latest, entry) => {
    const same =
      entry.id === turn.id ||
      turn.parts.includes(entry.id) ||
      (entry.who.kind === turn.who.kind &&
        entry.who.name === turn.who.name &&
        entry.label === turn.label &&
        entry.startedAt === turn.startedAt);
    return same ? Math.max(latest, entry.endedAt) : latest;
  }, turn.lastWriteAt);
}

async function releaseOpenTurn(
  owner: Owner,
  turn: Turn | null,
  who: HistoryWho,
  exclusive: boolean,
  projectDir: string,
): Promise<void> {
  if (!turn) return;
  if (owner.via !== "direct") {
    if (!exclusive || turn.who.name === who.name) await endTurn(owner, turn, projectDir);
    return;
  }
  const latest = await latestWrite(owner, turn);
  const live = historyDeps.now() - latest <= historyDeps.turnIdleMs;
  if (exclusive && live && turn.who.name !== who.name)
    throw new Refusal(`${turn.who.name}'s turn is open; it has to end before yours begins`);
  await endTurn(owner, turn, projectDir);
}

function entryOf(entries: readonly HistoryListItem[], ref: string): HistoryListItem {
  const found = entries.filter((entry) => entry.id.startsWith(ref));
  if (found.length === 1) return found[0]!;
  throw new Refusal(
    found.length ? `"${ref}" matches ${found.length} entries` : `No entry "${ref}" in this history`,
  );
}

/** A local ISO date or date-time, when `ref` is no entry id (a date like 2026-09-24 also reads as hex). */
function timeOf(entries: readonly HistoryListItem[], ref: string): number | null {
  if (!/^\d{4}-\d\d-\d\d(T.+)?$/.test(ref) || entries.some((entry) => entry.id.startsWith(ref)))
    return null;
  // A bare date would parse as UTC midnight; with a time it parses as local.
  const time = Date.parse(ref.includes("T") ? ref : `${ref}T00:00`);
  // Date.parse rolls 2026-02-31 over to March instead of refusing it.
  const [year, month, date] = ref.slice(0, 10).split("-").map(Number) as [number, number, number];
  const day = new Date(Date.UTC(year, month - 1, date));
  if (Number.isNaN(time) || day.getUTCMonth() !== month - 1 || day.getUTCDate() !== date)
    throw new Refusal(`"${ref}" is not a date`);
  return time;
}

/** A point is START, an entry id, or a time (the files right after the newest entry by then). */
function pointOf(entries: readonly HistoryListItem[], ref: string): string {
  if (ref === HISTORY_START) return ref;
  const time = timeOf(entries, ref);
  if (time === null) return entryOf(entries, ref).id;
  return entries[lastIndex(entries, (entry) => entry.endedAt <= time)]?.id ?? HISTORY_START;
}

function since(entries: HistoryListItem[], ref: string, who: HistoryWho): HistoryListItem[] {
  if (ref === "mine")
    return entries.slice(lastIndex(entries, (entry) => entry.who.name === who.name) + 1);
  const time = timeOf(entries, ref);
  if (time !== null) return entries.filter((entry) => entry.endedAt > time);
  return entries.slice(entries.indexOf(entryOf(entries, ref)) + 1);
}

function ago(at: number): string {
  const seconds = Math.max(0, Math.round((historyDeps.now() - at) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`;
  if (seconds < 86_400) return `${Math.round(seconds / 3600)}h ago`;
  return `${Math.round(seconds / 86_400)}d ago`;
}

function endedTurnText(entry: HistoryEntry | null, parts: readonly string[]): string {
  const earlier = parts.length - (entry ? 1 : 0);
  const text = entry
    ? line(entry)
    : earlier
      ? "Nothing changed since this turn's last command."
      : "Nothing changed in this turn.";
  return earlier ? `${text}\n(+${earlier} earlier part${earlier > 1 ? "s" : ""})` : text;
}

function line(entry: HistoryListItem | HistoryEntry): string {
  const paths = entry.files.map((file) => file.path);
  const files = paths.slice(0, 2).join(", ") + (paths.length > 2 ? ` +${paths.length - 2}` : "");
  const flags =
    "undone" in entry ? `${entry.undone ? " [undone]" : ""}${entry.pinned ? " [pinned]" : ""}` : "";
  return `${short(entry.id)}  ${ago(entry.endedAt)}  ${entry.who.name}  ${entry.label}  (${files})${flags}`;
}

/** The public entry shape: files as paths, no hashes. */
const publicEntry = (entry: HistoryEntry & Partial<HistoryListItem>) => ({
  id: entry.id,
  who: entry.who,
  label: entry.label,
  startedAt: entry.startedAt,
  endedAt: entry.endedAt,
  files: entry.files.map((file) => file.path),
  undone: entry.undone ?? false,
  pinned: entry.pinned ?? false,
});

const changeOf = (file: HistoryEntry["files"][number]) =>
  file.before === null ? "added" : file.after === null ? "deleted" : "modified";

function print(json: boolean, data: object, text: string): void {
  console.log(json ? JSON.stringify(withMeta(data), null, 2) : terminalLines(text));
}

async function textDiff(reader: Reader, entry: HistoryEntry): Promise<string> {
  const out: string[] = [];
  for (const file of entry.files) {
    if (isUncopiedMedia(file.path)) {
      out.push(`Media ${file.path} changed, not kept in history`);
      continue;
    }
    const sides = await Promise.all(
      [file.before, file.after].map((hash) => (hash ? reader.blob(hash) : Buffer.alloc(0))),
    );
    if (sides.some((bytes) => bytes.subarray(0, 8000).includes(0))) {
      out.push(`Binary ${file.path} changed`);
      continue;
    }
    out.push(unifiedDiff(file.path, sides[0]!.toString("utf-8"), sides[1]!.toString("utf-8")));
  }
  return out.join("\n");
}

/** `again` is the command to run once more with a choice: `undo <id>`, or `undo --who <name>` for a whole turn. */
function conflictText(
  entry: HistoryListItem,
  newer: HistoryListItem[],
  files: string[],
  again: string,
  dir: string | undefined,
): string {
  const shown = dir ? pathArg(dir) : "";
  const at = shown ? ` --dir ${shown}` : "";
  return [
    `${files.join(", ")} changed since "${entry.label}". Newer entries:`,
    ...newer.map((later) => `  ${line(later)}`),
    shown === null ? "Choose one, from the project folder:" : "Choose one:",
    `  hyperframes history ${again}${at} --just-this       put back only its files, over the newer edits to them`,
    `  hyperframes history ${again}${at} --back-to-before  go back to before it, undoing the newer entries too`,
  ].join("\n");
}

/**
 * What `undo --who` reverts: every entry of the agent's last turn still in effect, newest first. An agent that never
 * ended a turn here gets its newest entry.
 */
async function turnTargets(
  entries: HistoryListItem[],
  who: HistoryWho,
  dir: string,
): Promise<HistoryListItem[]> {
  const inEffect = (entry: HistoryListItem) => !entry.undone && !entry.undoes;
  const parts = await lastTurnParts(dir, who.name);
  const newest = entries[lastIndex(entries, (e) => e.who.name === who.name && inEffect(e))];
  const targets = parts
    ? entries.filter((entry) => parts.includes(entry.id) && inEffect(entry)).reverse()
    : newest
      ? [newest]
      : [];
  if (!targets.length)
    throw new Refusal(
      parts
        ? `${who.name}'s last turn has no change still in effect; undo an older entry by its id`
        : `${who.name} has no entry still in effect`,
    );
  return targets;
}

type Undone = { target: HistoryListItem; undo: HistoryEntry };
type Refused = { target: HistoryListItem; result: Extract<HistoryResult, { ok: false }> };

const redone = (owner: Owner, done: Undone, who: HistoryWho) =>
  owner.undo(done.undo.id, who).then(
    (redo) => redo.ok,
    (error: unknown) => {
      if (error instanceof HistoryRefusedError) return false;
      throw error;
    },
  );

/** A turn is undone whole or not at all: on a conflict, the parts this run already undid are redone. */
async function undoWhole(
  owner: Owner,
  targets: HistoryListItem[],
  who: HistoryWho,
  mode: UndoMode | undefined,
): Promise<{ undid: Undone[]; refused?: Refused }> {
  const undid: Undone[] = [];
  for (const target of targets) {
    const result = await owner.undo(target.id, who, mode);
    if (!result.ok) {
      const stillUndone: Undone[] = [];
      for (const done of undid.reverse())
        if (!(await redone(owner, done, who))) stillUndone.push(done);
      return { undid: stillUndone, refused: { target, result } };
    }
    if (result.entry) undid.push({ target, undo: result.entry });
  }
  return { undid };
}

async function runUndo(args: {
  ref?: string;
  who?: string;
  justThis?: boolean;
  backToBefore?: boolean;
  dir?: string;
  json: boolean;
}): Promise<void> {
  const mode: UndoMode | undefined = args.justThis
    ? "just-this"
    : args.backToBefore
      ? "back-to-before"
      : undefined;
  await withOwner("undo", args.dir, async (owner, turn, projectDir) => {
    const who = whoOf(args.who);
    // Undo ends the caller's own open turn first, so its entries can be undone.
    if (turn?.who.name === who.name) await endTurn(owner, turn, projectDir);
    const entries = await owner.list();
    const targets = args.ref
      ? [entryOf(entries, args.ref)]
      : await turnTargets(entries, who, projectDir);
    const { undid, refused } = await undoWhole(owner, targets, who, mode);
    if (refused) {
      const { target, result } = refused;
      setCommandExitCode(2);
      const now = await owner.list();
      const newer = result.conflict.newer.map((id) => entryOf(now, id));
      const again = args.ref
        ? `undo ${wordArg(short(target.id), "<its id>")}`
        : `undo --who ${wordArg(who.name, "<name>")}`;
      const stuck = undid.map(
        (done) => `${short(done.target.id)} stays undone: ${line(done.undo)}`,
      );
      return print(
        args.json,
        { ...result, ...(undid.length && { stillUndone: undid.map((d) => publicEntry(d.undo)) }) },
        [conflictText(target, newer, result.conflict.files, again, args.dir), ...stuck].join("\n"),
      );
    }
    print(
      args.json,
      {
        ok: true,
        entry: undid[0] ? publicEntry(undid[0].undo) : null,
        entries: undid.map((done) => publicEntry(done.undo)),
      },
      undid.map((done) => `Undid ${short(done.target.id)}: ${line(done.undo)}`).join("\n") ||
        "Nothing to undo.",
    );
  });
}

const isRefusal = (error: unknown): error is Error =>
  [
    Refusal,
    AmbiguousPreviewServerError,
    HistoryBusyError,
    HistoryIdError,
    HistoryRefusedError,
  ].some((kind) => error instanceof kind);

function refusalMessage(error: Error): string {
  if (!(error instanceof HistoryBusyError)) return error.message;
  const holder = Number.isFinite(error.pid) ? ` (pid ${error.pid})` : "";
  return `This project is open in another app${holder}, which keeps its history: undo, restore or pin there.`;
}

/** Refusals are the user's to fix: one line on stderr (or JSON on stdout) and exit 2, never a stack. */
function guarded<A>(run: (args: A, rawArgs: string[]) => Promise<void>) {
  return async (args: A, rawArgs: string[]) => {
    try {
      await run(args, rawArgs);
    } catch (error) {
      if (!isRefusal(error)) throw error;
      setCommandExitCode(2);
      const message = refusalMessage(error);
      if ((args as { json?: boolean }).json) print(true, jsonFailure("refused", message), message);
      else console.error(terminalLines(message));
    }
  };
}

const common = {
  dir: { type: "string", description: "Project directory (default: current)" },
  json: { type: "boolean", description: "Output as JSON", default: false },
} as const;

const sub = <A>(
  name: string,
  description: string,
  args: ArgsDef,
  run: (args: A, rawArgs: string[]) => Promise<void>,
) =>
  defineCommand({
    meta: { name, description },
    args: { ...common, ...args },
    run: ({ args: parsed, rawArgs }) => guarded(run)(parsed as A, rawArgs),
  });

/** The files `--path` names, or undefined without the flag. A flag with no file must not restore everything. */
function restorePaths(path: string | undefined, rawArgs: string[]): string[] | undefined {
  if (path === undefined) return undefined;
  const paths = repeated(rawArgs, "--path");
  if (!path || !paths.length || paths.includes(""))
    throw new Refusal("--path takes a file in the project, such as compositions/score.html");
  return paths;
}

const listEntries = async (args: {
  _?: string[];
  since?: string;
  who?: string;
  limit?: string;
  dir?: string;
  json: boolean;
}) => {
  if (args._?.[0]) return;
  await withReader("list", args.dir, async (reader) => {
    const all = await reader.list();
    const picked = args.since ? since(all, args.since, whoOf(args.who)) : all;
    const limit = Number(args.limit ?? 20);
    if (!Number.isInteger(limit) || limit < 1)
      throw new Refusal("--limit takes a whole number above 0");
    const shown = picked.slice(-limit).reverse();
    const more = picked.length - shown.length;
    const text = shown.map(line).join("\n") || "No changes recorded.";
    print(
      args.json,
      { entries: shown.map(publicEntry) },
      more ? `${text}\n(${more} older; --limit)` : text,
    );
  });
};

export default defineCommand({
  meta: { name: "history", description: "List, undo and restore the project's recorded changes" },
  args: {
    ...common,
    since: { type: "string", description: "Only entries after an entry id, a time, or 'mine'" },
    who: { type: "string", description: "Your name, for --since mine" },
    limit: { type: "string", description: "Newest entries to show (default 20)" },
  },
  subCommands: {
    show: () =>
      sub<{ ref: string; diff: boolean; dir?: string; json: boolean }>(
        "show",
        "One entry's files, before and after",
        { ref: { type: "positional", required: true }, diff: { type: "boolean", default: false } },
        (args) =>
          withReader("show", args.dir, async (reader) => {
            const entry = entryOf(await reader.list(), args.ref);
            const changes = entry.files.map((file) => ({
              path: file.path,
              change: changeOf(file),
            }));
            const diff = args.diff ? await textDiff(reader, entry) : undefined;
            const marks = changes.map((file) => `  ${file.change[0]!.toUpperCase()} ${file.path}`);
            print(
              args.json,
              { entry: publicEntry(entry), changes, ...(diff !== undefined && { diff }) },
              `${line(entry)}\n${diff ?? marks.join("\n")}`,
            );
          }),
      ),
    undo: () =>
      sub(
        "undo",
        "Undo an entry (default: your newest one still in effect)",
        {
          ref: { type: "positional", required: false },
          who: { type: "string", description: "Your name" },
          "just-this": { type: "boolean", default: false },
          "back-to-before": { type: "boolean", default: false },
        },
        runUndo,
      ),
    restore: () =>
      sub<{ ref: string; path?: string; who?: string; dir?: string; json: boolean }>(
        "restore",
        "Make the files what they were right after an entry, a time, or 'start'",
        {
          ref: { type: "positional", required: true },
          path: {
            type: "string",
            description: "Restore only this project file and leave the rest (repeatable)",
          },
          who: { type: "string" },
        },
        async (args, rawArgs) => {
          const paths = restorePaths(args.path, rawArgs);
          await withOwner("restore", args.dir, async (owner) => {
            const entry = await owner.restore(
              pointOf(await owner.list(), args.ref),
              whoOf(args.who),
              paths,
            );
            print(
              args.json,
              { entry: entry && publicEntry(entry) },
              entry ? `Restored: ${line(entry)}` : "Already there.",
            );
          });
        },
      ),
    peek: () =>
      sub<{ ref: string; path?: string; dir?: string; json: boolean }>(
        "peek",
        "The files at an entry, a time, or 'start' (read-only); with a path, that file",
        {
          ref: { type: "positional", required: true },
          path: { type: "positional", required: false },
        },
        (args) =>
          withReader("peek", args.dir, async (reader) => {
            const files = await reader.peek(pointOf(await reader.list(), args.ref));
            if (!files) throw new Refusal("That point is no longer kept");
            if (!args.path) return print(args.json, { files }, Object.keys(files).join("\n"));
            const hash = files[args.path];
            if (!hash) throw new Refusal(`${args.path} did not exist then`);
            if (isUncopiedMedia(args.path))
              throw new Refusal(
                `${args.path} is video or audio: the history keeps that it changed, not its bytes`,
              );
            process.stdout.write(await reader.blob(hash));
          }),
      ),
    pin: () =>
      sub<{ ref: string; off: boolean; dir?: string; json: boolean }>(
        "pin",
        "Keep an entry (and what it needs) when old history is trimmed",
        { ref: { type: "positional", required: true }, off: { type: "boolean", default: false } },
        (args) =>
          withOwner("pin", args.dir, async (owner) => {
            const entry = entryOf(await owner.list(), args.ref);
            await owner.pin(entry.id, !args.off);
            print(
              args.json,
              { id: entry.id, pinned: !args.off },
              `${args.off ? "Unpinned" : "Pinned"} ${short(entry.id)}`,
            );
          }),
      ),
    begin: () =>
      sub<{ who: string; label: string; exclusive: boolean; dir?: string; json: boolean }>(
        "begin",
        "Start a turn: your writes until `end` become one entry under your name",
        {
          who: { type: "string", required: true },
          label: { type: "string", required: true },
          exclusive: {
            type: "boolean",
            default: false,
            description: "Refuse while another agent's turn is open, instead of ending it",
          },
        },
        (args) =>
          withOwner("begin", args.dir, async (owner, turn, projectDir) => {
            const who = whoOf(args.who);
            await releaseOpenTurn(owner, turn, who, args.exclusive, projectDir);
            const { id, startedAt } = await owner.begin(
              who,
              args.label,
              args.exclusive && owner.via === "preview",
            );
            try {
              await writeTurn(projectDir, {
                via: owner.via,
                id,
                who,
                label: args.label,
                startedAt,
                lastWriteAt: startedAt,
                parts: [],
              });
            } catch (error) {
              await owner.end(id).catch(() => null);
              throw error;
            }
            print(args.json, { entryId: id }, short(id));
          }),
      ),
    end: () =>
      sub<{ who?: string; ifOpen: boolean; dir?: string; json: boolean }>(
        "end",
        "End your turn and print its entry",
        {
          who: { type: "string", description: "Refuse unless the open turn is this agent's" },
          "if-open": {
            type: "boolean",
            default: false,
            description: "Succeed with no entry when no turn is open",
          },
        },
        (args) =>
          withOwner("end", args.dir, async (owner, turn, projectDir) => {
            if (!turn && args.ifOpen)
              return print(args.json, { entry: null, parts: [] }, "No turn is open.");
            if (!turn) throw new Refusal("No turn is open; start one with history begin");
            if (args.who !== undefined && turn.who.name !== args.who)
              throw new Refusal(`The open turn is ${turn.who.name}'s, not ${args.who}'s`);
            const { entry, parts } = await endTurn(owner, turn, projectDir);
            print(
              args.json,
              { entry: entry && publicEntry(entry), parts },
              endedTurnText(entry, parts),
            );
          }),
      ),
  },
  run: ({ args, rawArgs }) => guarded(listEntries)(args, rawArgs),
});
