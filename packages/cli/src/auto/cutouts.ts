// HeyGen's cut-outs of a run, one job per effect's seconds, all going at once: each made by the CLI's own
// `media-use generate --type cutout` on the person's plan. One that HeyGen never takes, or that waits far longer than the
// others took, is stopped, so a run is never held up by one job.
import { type ChildProcess, execFile } from "node:child_process";
import { rename, rm, stat } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { type Clip, cutPart, keptCutout, span, storedCut } from "./clip.js";
import { folderIn, writeOver } from "./output.js";
import { busyWith, failureIn, type Mailbox } from "./mailbox.js";
import { projectEnvForChild } from "../utils/dotEnv.js";

export const CUTOUT_WAIT_MS = 60_000;

/** How long a job waits after HeyGen took it, from how long new jobs took (one back within `REUSED` was made before): two
 * and a half to three minutes, longer for a long clip or after a slow one. */
export function cutOutQueue(now = Date.now) {
  const [LEAST, MOST, A_SECOND, SLOWEST, REUSED] = [150_000, 180_000, 10_000, 3, 10_000];
  const out = new Map<string, { at: number; seconds: number }>();
  let [moved, slowest] = [0, 0];
  return {
    taken: (id: string, seconds: number) => void out.set(id, { at: now(), seconds }),
    /** `ended`: HeyGen answered, with a cut-out or a refusal; false when it was stopped here. */
    gone(id: string, ended: boolean) {
      const one = out.get(id);
      out.delete(id);
      if (!one || !ended || now() - one.at <= REUSED) return;
      slowest = Math.max(slowest, now() - Math.max(moved, one.at));
      moved = now();
    },
    stuck(id: string) {
      const one = out.get(id);
      if (!one) return false;
      const longest = Math.max(...[...out.values()].map((each) => each.seconds));
      return (
        now() - Math.max(moved, one.at) >
        Math.min(MOST, Math.max(LEAST, longest * A_SECOND, slowest * SLOWEST))
      );
    },
  };
}

/** The job's answer with every leg's time in ms: the cut and the trim here, and HeyGen's own legs as it told them. */
function timed(stdout: string, cut: number, trim: number): string {
  let said: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(stdout);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
      said = parsed as Record<string, unknown>;
  } catch {
    said = { said: stdout.slice(-500) };
  }
  const legs = said.ms && typeof said.ms === "object" ? said.ms : {};
  return JSON.stringify({ ...said, ms: { cut, ...legs, trim } }, null, 2);
}

let cli: ((projectFolders: string[]) => [string, string[]]) | null = null;
let projectFolders: string[] = [];
let found: [string, string[]] | null = null;

export const useCli = (find: (projectFolders: string[]) => [string, string[]]): void => {
  cli = find;
  found = null;
};

export const useProjectFolders = (...folders: string[]): void => {
  projectFolders = folders;
  found = null;
};

/** The CLI as a child: the one `useCli` named, else this process's own runtime, loader and script. */
export const selfCommand = (args: string[]): [string, string[]] => {
  if (!cli) return [process.execPath, [...process.execArgv, process.argv[1] ?? "", ...args]];
  found ??= cli(projectFolders);
  const [command, lead] = found;
  if (!isAbsolute(command))
    throw new Error(`the CLI is started only by absolute path, not ${command}`);
  return [command, [...lead, ...args]];
};

/** The CLI run as a child in the project, to its end; throws with its last words when it fails. */
export const selfRun = (args: string[], cwd: string, timeout: number): Promise<void> =>
  new Promise((done, fail) => {
    const [command, lead] = selfCommand(args);
    execFile(
      command,
      lead,
      { cwd, env: projectEnvForChild(), maxBuffer: 16 * 1024 * 1024, timeout },
      (err, _out, said) =>
        err ? fail(new Error(`${err.message}\n${String(said).slice(-300)}`)) : done(),
    );
  });

const TAKEN_MS = 25_000;
const TAKEN_MB_MS = 1_000;
const REFUSED_MS = 15_000;
const MATTE = "matte.webm";
/** The opening's seconds, cut out before the plan so the first effect never waits and the opening is never empty. */
export const OPENING_S = 8;

type Seconds = { id: string; start: number; end: number; effect: { name: string } };

export class Cutouts {
  private readonly queue = cutOutQueue();
  private readonly sending = new Map<string, number>();
  private readonly going = new Map<string, Promise<string>>();
  private readonly children = new Set<ChildProcess>();
  private stopped = false;

  constructor(
    private readonly clip: Clip,
    private readonly workDir: string,
    private readonly onStatus: (message: string) => void,
    private readonly mailbox: Mailbox | null = null,
  ) {}

  /** Ends every job still going and sends no more: a run that has ended spends nothing further. */
  stop(): void {
    this.stopped = true;
    for (const child of this.children) child.kill("SIGKILL");
    this.children.clear();
  }

  private openingKept: { end: number; made: Promise<string> } | null = null;

  /** The opening's cut-out, asked now: an effect inside its seconds is cut from it. */
  opening(): Promise<string> {
    if (!this.openingKept) {
      const end = Math.min(OPENING_S, this.clip.seconds);
      const p = { id: "opening", start: 0, end, effect: { name: "the opening" } };
      this.openingKept = { end, made: this.of(p) };
    }
    return this.openingKept.made;
  }

  /** The cut-out of p's seconds: a WebM with alpha, asked once whoever asks. */
  of(p: Seconds): Promise<string> {
    const kept = join(this.workDir, `cutout-${span(p)}.webm`);
    let one = this.going.get(kept);
    if (!one) {
      const opening = this.openingKept;
      one =
        opening && p.id !== "opening" && p.end <= opening.end + 1e-3
          ? opening.made.then(async (file) => {
              await cutPart(file, 0, p.start, p.end, kept);
              return kept;
            })
          : this.made(p, kept);
      this.going.set(kept, one);
    }
    return one;
  }

  private async made(p: Seconds, kept: string): Promise<string> {
    if (await keptCutout(kept)) return kept;
    await rm(kept, { force: true });
    const at = join(this.workDir, `cut-out-${p.id}`);
    const cutFrom = Date.now();
    const sent = await busyWith(async () => {
      await rm(at, { recursive: true, force: true });
      folderIn(this.workDir, at);
      return storedCut(p, this.clip, join(at, "clip.mp4"));
    });
    const cutMs = Date.now() - cutFrom;
    const cut = sent.file;
    const size = (await stat(cut)).size / 1e6;
    const from = Date.now();
    const minutes = (t: number) =>
      `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;
    this.onStatus(
      `Sending ${minutes(p.start)} to ${minutes(p.end)} of your clip (${size.toFixed(1)} MB) to HeyGen to cut you out, for ${p.effect.name}`,
    );
    if (this.mailbox) return this.fromServer(p, at, kept);
    let silent = false;
    const job = () =>
      new Promise<string>((done, fail) => {
        if (this.stopped) return fail(new Error("the run ended first"));
        silent = false;
        let tooLong = false;
        const [command, args] = selfCommand([
          "media-use",
          "generate",
          "--type=cutout",
          "--video=clip.mp4",
          `--out=${MATTE}`,
          "--json",
        ]);
        const child = execFile(
          command,
          args,
          { cwd: at, env: projectEnvForChild(), maxBuffer: 16 * 1024 * 1024 },
          (err, stdout, errText) => {
            this.children.delete(child);
            clearTimeout(late);
            clearInterval(look);
            this.sending.delete(p.id);
            this.queue.gone(p.id, !silent && !tooLong);
            const said =
              String(errText || stdout || "")
                .trim()
                .split("\n")
                .filter(Boolean)
                .at(-1) ?? "the cut-out command failed";
            if (err)
              fail(
                new Error(
                  silent
                    ? "HeyGen never took it"
                    : tooLong
                      ? "it waited far longer than the others"
                      : said.slice(-300),
                ),
              );
            else done(stdout);
          },
        );
        this.children.add(child);
        this.sending.set(p.id, size);
        // HeyGen took it once it says anything; one that uploads and then says nothing never will.
        const late = setTimeout(
          () => {
            silent = true;
            child.kill("SIGKILL");
          },
          TAKEN_MS + TAKEN_MB_MS * [...this.sending.values()].reduce((a, b) => a + b, 0),
        );
        const look = setInterval(() => {
          if (!this.queue.stuck(p.id)) return;
          tooLong = true;
          child.kill("SIGKILL");
        }, 2_000);
        const heard = () => {
          if (!this.sending.delete(p.id)) return;
          clearTimeout(late);
          this.queue.taken(p.id, p.end - p.start);
        };
        child.stdout?.once("data", heard);
        child.stderr?.once("data", heard);
      });
    // Only what is refused at once is asked again: a job that ran and failed would fail the same way.
    const stdout = await job().catch(async (err: unknown) => {
      if (!silent && Date.now() - from > REFUSED_MS) throw err;
      await new Promise((go) => setTimeout(go, 4_000));
      return job();
    });
    // The matte starts at the effect's own start: it is kept as HeyGen made it, its short tail never shown.
    const trimFrom = Date.now();
    await rename(join(at, MATTE), kept);
    await writeOver(join(at, "job.json"), timed(stdout, cutMs, Date.now() - trimFrom));
    return kept;
  }

  /** The cut-out asked of the server that started the run: it writes the matte where the need says. */
  private async fromServer(p: Seconds, at: string, kept: string): Promise<string> {
    // Outside the job's folder, which each round empties before it cuts the seconds again.
    const made = join(this.mailbox!.dir, "made", `${p.id}-${span(p)}.webm`);
    folderIn(dirname(this.mailbox!.dir), dirname(made));
    const answer = await this.mailbox!.need("cutout", p.id, {
      input: this.mailbox!.inProject(join(at, "clip.mp4")),
      out: this.mailbox!.inProject(made),
      start: p.start,
      end: p.end,
      effect: p.effect.name,
      within_ms: CUTOUT_WAIT_MS,
    });
    const failed = failureIn(answer);
    if (failed) throw failed;
    await writeOver(join(at, "job.json"), JSON.stringify(answer));
    await this.mailbox!.takeMade(made, kept);
    return kept;
  }
}
