// A run's work folder: what each step reads of the steps before it. Every step is a command of its own (the server runs
// them one at a time, with the model calls in between), so what they share is written here, never held in memory.
import { execFile } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { isWithinProjectRoot } from "@hyperframes/parsers/asset-resolution";
import { BodyReader } from "./body.js";
import { busyWith } from "./mailbox.js";
import { selfCommand, useProjectFolders } from "./cutouts.js";
import { projectEnvForChild } from "../utils/dotEnv.js";
import { type Clip, clipOf, refuse, type Scanned, scanned, wordsOf } from "./clip.js";
import {
  appendTo,
  folderIn,
  isOwnFile,
  ownOrMissing,
  refuseLinksBelow,
  workFolder,
  writeOver,
} from "./output.js";
import { Refused } from "./refused.js";
import { fileBelow } from "./fileBelow.js";
import { type Json, type JsonObject, listOf, objectOf, readJson, round } from "./json.js";
import {
  type Effect,
  type LibraryVersion,
  libraryEffects,
  libraryVersion,
  pool,
} from "./library.js";
import { isMotion, type Motion, readHeads, readMotion } from "./motion.js";
import { BRAND_FILE, type Brand, brandOf, ownStyle } from "./brand.js";
import { type Placed, type Style, stylesFrom } from "./plan.js";
import { isCaption, type Preset, presetAt } from "./preset.js";
import { useTemplates } from "./sameOrigin.js";
import type { Word } from "./words.js";

// Stages that wait on a model's answer: a round whose only stages going are these can move no further on its own.
const CLOCKS = "clocks";
const WAITS = /^(pick|write plan|layout|fit \d+|look p?\d+|loop p?\d+)$/;

export interface State extends Partial<LibraryVersion> {
  project: string;
  library: string;
  clip: string;
  run_id: string;
  /** A style preset of the library: <library>/presets/<style>. */
  style?: string;
}

export class Work {
  private clipKept: Clip | null = null;
  private wordsKept: Promise<Word[]> | null = null;
  private motionKept: Motion | null = null;
  private readonly handsKept = new Map<string, Promise<Motion>>();
  private readerKept: BodyReader | null = null;
  private scanKept: Promise<Scanned> | null = null;
  private presetKept: Preset | null | undefined = undefined;
  private presetTextKept: string | undefined;
  private effectsKept: Promise<Map<string, Effect>> | null = null;
  private stylesKept: Promise<Style[]> | null = null;
  private brandKept: Brand | null = null;
  private readonly checkedKept = new Map<string, { text: string; made: Promise<Placed[]> }>();

  constructor(
    readonly dir: string,
    readonly state: State,
    readonly onStatus: (message: string) => void = () => {},
  ) {
    useProjectFolders(state.project, dir);
    useTemplates(state.project, async () =>
      [...(await this.effects()).values()].map((one) => one.template),
    );
  }

  static async create(
    dir: string,
    state: State,
    onStatus?: (message: string) => void,
  ): Promise<Work> {
    const kept = { ...state, ...libraryVersion(state.library) };
    const at = resolve(workFolder(state.project, dir, { make: true }));
    await mkdir(at, { recursive: true });
    await writeOver(join(at, "state.json"), JSON.stringify(kept, null, 1));
    return new Work(at, kept, onStatus);
  }

  static async open(
    dir: string,
    onStatus?: (message: string) => void,
    project?: string,
    library?: string,
  ): Promise<Work> {
    // The folder is checked before its state is read: the state cannot vouch for the folder it sits in.
    const at = resolve(workFolder(project ?? process.cwd(), dir, { byCurrentFolder: !project }));
    const stateFile = ownOrMissing(join(at, "state.json"));
    const given = await readJson(stateFile).catch(() =>
      refuse(
        `${dir} is not an Auto work folder: run \`hyperframes auto read\` first.`,
        "work_folder",
      ),
    );
    const state = objectOf(given);
    const root = project === undefined ? keptProject(at, state.project) : resolve(project);
    workFolder(root, at);
    const style = typeof state.style === "string" ? keptStyle(state.style) : undefined;
    return new Work(
      at,
      {
        project: root,
        library: library === undefined ? keptLibrary(root, state.library) : resolve(library),
        clip: String(state.clip),
        run_id: String(state.run_id ?? ""),
        ...(style ? { style } : {}),
        library_version: typeof state.library_version === "string" ? state.library_version : null,
        library_serial: typeof state.library_serial === "number" ? state.library_serial : null,
      },
      onStatus,
    );
  }

  file(name: string): string {
    if (!fileBelow(this.dir, name))
      throw new Refused(
        `${JSON.stringify(name)} is not a file inside the work folder ${this.dir}.`,
      );
    return join(this.dir, name);
  }

  async json(name: string): Promise<Json> {
    return readJson(ownOrMissing(this.file(name)));
  }

  async write(name: string, value: Json | string): Promise<void> {
    await writeOver(this.file(name), typeof value === "string" ? value : JSON.stringify(value));
  }

  has(name: string): boolean {
    return isOwnFile(this.file(name));
  }

  get reader(): BodyReader {
    this.readerKept ??= new BodyReader(this.onStatus);
    return this.readerKept;
  }

  async close(): Promise<void> {
    await this.readerKept?.close();
    this.readerKept = null;
  }

  async clip(): Promise<Clip> {
    this.clipKept ??= await clipOf(this.state.project, this.state.clip);
    return this.clipKept;
  }

  async words(): Promise<Word[]> {
    this.wordsKept ??= this.clip().then((clip) =>
      this.timed("transcribe", () =>
        wordsOf(clip, this.file("transcript.json"), (from, into) =>
          transcribe(this.state.project, from, into),
        ),
      ),
    );
    this.wordsKept.catch(() => (this.wordsKept = null));
    return this.wordsKept;
  }

  async motion(): Promise<Motion> {
    await this.clip();
    if (this.motionKept) return this.motionKept;
    if (this.has("motion.json")) {
      const kept = await this.json("motion.json");
      if (isMotion(kept)) {
        this.motionKept = kept;
        return kept;
      }
    }
    const { heads } = await this.scan();
    const made = await this.timed("heads", () => readHeads(this.reader, heads));
    await this.write("motion.json", made);
    this.motionKept = made;
    return made;
  }

  handsIn(from: number, to: number): Promise<Motion> {
    const key = `${from}-${to}`;
    const kept = this.handsKept.get(key);
    if (kept) return kept;
    const file = `hands-${key}.json`;
    const reading = this.clip().then(async (clip) => {
      if (this.has(file)) {
        const kept = await this.json(file);
        if (isMotion(kept)) return kept;
      }
      const made = await this.timed("hands", () =>
        readMotion(
          this.reader,
          clip.path,
          from,
          Math.min(to, clip.seconds),
          clip.width,
          clip.height,
        ),
      );
      await this.write(file, made);
      return made;
    });
    this.handsKept.set(key, reading);
    reading.catch(() => this.handsKept.delete(key));
    return reading;
  }

  async shots(): Promise<number[]> {
    if (this.has("cuts.json")) return listOf(await this.json("cuts.json")).map(Number);
    const found = (await this.scan()).cuts;
    await this.write("cuts.json", found);
    return found;
  }

  scan(): Promise<Scanned> {
    this.scanKept ??= this.clip().then((clip) =>
      this.timed("scan", () => scanned(clip.path, this.file("scan"))),
    );
    this.scanKept.catch(() => (this.scanKept = null));
    return this.scanKept;
  }

  get preset(): Preset | null {
    if (this.presetKept === undefined) {
      const style = this.state.style;
      this.presetKept = style ? presetAt(join(this.state.library, "presets", style)) : null;
      if (style && !this.presetKept)
        throw new Refused(
          `There is no style ${style} in the library: ${join(this.state.library, "presets", style, "preset.json")} is not there.`,
          "no_style",
        );
    }
    return this.presetKept;
  }

  presetText(preset: Preset): string {
    return (this.presetTextKept ??= readFileSync(join(preset.folder, "STYLE.md"), "utf8"));
  }

  private graphic(effect: Effect): boolean {
    return !this.preset || !isCaption(this.preset, effect.id);
  }

  checkEffects(): void {
    const folder = this.preset?.folder ?? this.state.library;
    for (const effect of libraryEffects(folder)) if (this.graphic(effect)) return;
    throw new Refused(`No readable effects in ${folder}.`);
  }

  /** The graphics to choose from: the preset's own (not its caption treatments), or the library's. */
  effects(): Promise<Map<string, Effect>> {
    this.effectsKept ??= (async () => {
      const clip = await this.clip();
      const preset = this.preset;
      const all = pool(preset?.folder ?? this.state.library, clip, (await this.words()).length > 0);
      return new Map(all.filter((e) => this.graphic(e)).map((e) => [e.id, e]));
    })();
    this.effectsKept.catch(() => (this.effectsKept = null));
    return this.effectsKept;
  }

  styles(): Promise<Style[]> {
    this.stylesKept ??= readJson(join(this.state.library, "styles", "styles.json")).then(
      stylesFrom,
    );
    this.stylesKept.catch(() => (this.stylesKept = null));
    return this.stylesKept;
  }

  /** What `check` makes of the plan in `name`, made again only when the file has changed. */
  async checked(name: string, check: (given: Json) => Promise<Placed[]>): Promise<Placed[]> {
    const text = await readFile(ownOrMissing(this.file(name)), "utf8");
    const kept = this.checkedKept.get(name);
    if (kept?.text === text) return kept.made;
    const made = check(JSON.parse(text));
    this.checkedKept.set(name, { text, made });
    made.catch(() => this.checkedKept.delete(name));
    return made;
  }

  get brand(): Brand | null {
    if (!this.brandKept && this.has(BRAND_FILE)) {
      const kept = objectOf(JSON.parse(readFileSync(this.file(BRAND_FILE), "utf8")));
      this.brandKept = brandOf(this.state.project, String(kept.block ?? ""));
    }
    return this.brandKept;
  }

  /** The style the plan chose for this video, or made from the project's brand. */
  async style(): Promise<Style | null> {
    const chosen = this.has("chosen.json") ? objectOf(await this.json("chosen.json")) : {};
    const styles = await this.styles();
    if (this.brand) return ownStyle(chosen.style ?? null, this.brand, styles);
    return styles.find((s) => s.id === chosen.style) ?? null;
  }

  async key(): Promise<number[][]> {
    const chosen = this.has("chosen.json") ? objectOf(await this.json("chosen.json")) : {};
    return listOf(chosen.key).map((k) => listOf(k).map(Number));
  }

  async timed<T>(stage: string, work: () => Promise<T>): Promise<T> {
    const from = Date.now();
    try {
      return await (WAITS.test(stage) ? work() : busyWith(work));
    } finally {
      await appendTo(
        this.file("times.jsonl"),
        `${JSON.stringify({ stage, seconds: round((Date.now() - from) / 1000, 1), at: new Date().toISOString() })}\n`,
      );
    }
  }

  /** When `key` first started, kept in the folder: each round of `auto next` starts again, and must not get more time. */
  async startedAt(key: string): Promise<number> {
    const name = join(CLOCKS, `${key.replace(/[^a-z0-9]+/gi, "-")}.txt`);
    if (this.has(name)) return Number(await readFile(this.file(name), "utf8"));
    const now = Date.now();
    folderIn(this.dir, this.file(CLOCKS));
    await writeOver(this.file(name), String(now));
    return now;
  }

  async noted(line: JsonObject): Promise<void> {
    await appendTo(this.file("notes.jsonl"), `${JSON.stringify(line)}\n`);
  }
}

function keptProject(dir: string, named: Json | undefined): string {
  if (
    typeof named !== "string" ||
    !isAbsolute(named) ||
    resolve(dir) !== join(resolve(named), ".hyperframes", "auto")
  )
    throw new Error(
      `${dir} is not the .hyperframes/auto folder of the project its state.json names; give the project with --project`,
    );
  return resolve(named);
}

function keptLibrary(project: string, named: Json | undefined): string {
  if (typeof named !== "string" || !isWithinProjectRoot(project, resolve(project, named)))
    throw new Error(
      `the library in the work folder's state.json is not inside ${project}; give the library with --library`,
    );
  const library = resolve(project, named);
  refuseLinksBelow(project, library);
  if (!statSync(library, { throwIfNoEntry: false })?.isDirectory())
    throw new Error(
      "the library in the work folder's state.json is not a folder; give the library with --library",
    );
  return library;
}

function keptStyle(named: string): string {
  if (!/^[\w][\w.-]*$/.test(named) || named.includes(".."))
    throw new Error(`the style in the work folder's state.json is not a preset's name: ${named}`);
  return named;
}

const execFileAsync = promisify(execFile);

/** The CLI's own transcribe on HeyGen's speech model, run as a command; with no HeyGen sign-in it fails and says so. */
export async function transcribe(project: string, clip: string, into: string): Promise<void> {
  const [command, args] = selfCommand(["transcribe", clip, "--dir", into, "--engine", "heygen"]);
  await execFileAsync(command, args, {
    cwd: project,
    env: projectEnvForChild(),
    timeout: 660_000,
    maxBuffer: 64 * 1024 * 1024,
  });
}
