// A run's work folder: what each step reads of the steps before it. Every step is a command of its own (the server runs
// them one at a time, with the model calls in between), so what they share is written here, never held in memory.
import { execFile } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { isWithinProjectRoot } from "@hyperframes/parsers/asset-resolution";
import { BodyReader } from "./body.js";
import { selfCommand, useProjectFolders } from "./cutouts.js";
import { type Clip, clipOf, cutsIn, refuse, smallOf, wordsOf } from "./clip.js";
import {
  appendTo,
  isOwnFile,
  ownOrMissing,
  refuseLinksBelow,
  workFolder,
  writeOver,
} from "./output.js";
import { Refused } from "./refused.js";
import { type Json, type JsonObject, listOf, objectOf, readJson, round } from "./json.js";
import { type Effect, type LibraryVersion, libraryVersion, pool } from "./library.js";
import { isMotion, type Motion, readHeads, readMotion } from "./motion.js";
import { type Placed, type Style, stylesFrom } from "./plan.js";
import { isCaption, type Preset, presetAt } from "./preset.js";
import type { Word } from "./words.js";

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
  private wordsKept: Word[] | null = null;
  private motionKept: Motion | null = null;
  private readonly handsKept = new Map<string, Promise<Motion>>();
  private readerKept: BodyReader | null = null;
  private presetKept: Preset | null | undefined = undefined;
  private effectsKept: Promise<Map<string, Effect>> | null = null;
  private stylesKept: Promise<Style[]> | null = null;
  private readonly checkedKept = new Map<string, { text: string; made: Promise<Placed[]> }>();

  constructor(
    readonly dir: string,
    readonly state: State,
    readonly onStatus: (message: string) => void = () => {},
  ) {
    useProjectFolders(state.project, dir);
  }

  static async create(
    dir: string,
    state: State,
    onStatus?: (message: string) => void,
  ): Promise<Work> {
    const kept = { ...state, ...libraryVersion(state.library) };
    await mkdir(workFolder(state.project, dir), { recursive: true });
    await writeOver(join(dir, "state.json"), JSON.stringify(kept, null, 1));
    return new Work(resolve(dir), kept, onStatus);
  }

  static async open(
    dir: string,
    onStatus?: (message: string) => void,
    project?: string,
    library?: string,
  ): Promise<Work> {
    // The folder is checked before its state is read: the state cannot vouch for the folder it sits in.
    workFolder(project ?? process.cwd(), dir);
    const stateFile = ownOrMissing(join(dir, "state.json"));
    const given = await readJson(stateFile).catch(() =>
      refuse(`${dir} is not an Auto work folder: run \`hyperframes auto read\` first.`),
    );
    const state = objectOf(given);
    const root = project === undefined ? keptProject(dir, state.project) : resolve(project);
    workFolder(root, dir);
    const style = typeof state.style === "string" ? keptStyle(state.style) : undefined;
    return new Work(
      resolve(dir),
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
    this.wordsKept ??= await wordsOf(
      this.state.project,
      await this.clip(),
      this.file("transcript.json"),
      (clip, into) => transcribe(this.state.project, clip, into),
      Number(process.env.HF_AUTO_TRANSCRIPT_WAIT) || 0,
    );
    return this.wordsKept;
  }

  async motion(): Promise<Motion> {
    if (this.motionKept) return this.motionKept;
    if (this.has("motion.json")) {
      const kept = await this.json("motion.json");
      if (isMotion(kept)) {
        this.motionKept = kept;
        return kept;
      }
    }
    const clip = await this.clip();
    const made = await this.timed("heads", () => readHeads(this.reader, clip.path, clip.seconds));
    await this.write("motion.json", made);
    this.motionKept = made;
    return made;
  }

  handsIn(from: number, to: number): Promise<Motion> {
    const key = `${from}-${to}`;
    const kept = this.handsKept.get(key);
    if (kept) return kept;
    const reading = this.clip().then((clip) =>
      this.timed("hands", () =>
        readMotion(
          this.reader,
          clip.path,
          from,
          Math.min(to, clip.seconds),
          clip.width,
          clip.height,
        ),
      ),
    );
    this.handsKept.set(key, reading);
    reading.catch(() => this.handsKept.delete(key));
    return reading;
  }

  async shots(): Promise<number[]> {
    if (this.has("cuts.json")) return listOf(await this.json("cuts.json")).map(Number);
    const found = await this.timed("shots", async () => cutsIn(await this.clip()));
    await this.write("cuts.json", found);
    return found;
  }

  async small(): Promise<string> {
    return smallOf(await this.clip(), this.dir);
  }

  /** The style preset this run is in, or null. */
  get preset(): Preset | null {
    if (this.presetKept === undefined) {
      const style = this.state.style;
      this.presetKept = style ? presetAt(join(this.state.library, "presets", style)) : null;
      if (style && !this.presetKept)
        throw new Refused(
          `There is no style ${style} in the library: ${join(this.state.library, "presets", style, "preset.json")} is not there.`,
        );
    }
    return this.presetKept;
  }

  /** The graphics to choose from: the preset's own (not its caption treatments), or the library's. */
  effects(): Promise<Map<string, Effect>> {
    this.effectsKept ??= (async () => {
      const clip = await this.clip();
      const preset = this.preset;
      const all = pool(preset?.folder ?? this.state.library, clip, (await this.words()).length > 0);
      return new Map(all.filter((e) => !preset || !isCaption(preset, e.id)).map((e) => [e.id, e]));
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

  /** The style the plan chose for this video. */
  async style(): Promise<Style | null> {
    const chosen = this.has("chosen.json") ? objectOf(await this.json("chosen.json")) : {};
    return (await this.styles()).find((s) => s.id === chosen.style) ?? null;
  }

  async key(): Promise<number[][]> {
    const chosen = this.has("chosen.json") ? objectOf(await this.json("chosen.json")) : {};
    return listOf(chosen.key).map((k) => listOf(k).map(Number));
  }

  async timed<T>(stage: string, work: () => Promise<T>): Promise<T> {
    const from = Date.now();
    try {
      return await work();
    } finally {
      await appendTo(
        this.file("times.jsonl"),
        `${JSON.stringify({ stage, seconds: round((Date.now() - from) / 1000, 1), at: new Date().toISOString() })}\n`,
      );
    }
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
    timeout: 660_000,
    maxBuffer: 64 * 1024 * 1024,
  });
}
