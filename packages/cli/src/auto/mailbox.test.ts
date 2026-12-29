import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AskError, type AskRequest } from "./ask.js";
import { busyWith, failureIn, Mailbox, MailboxAsker } from "./mailbox.js";

const fresh = () => {
  const project = mkdtempSync(join(tmpdir(), "hf-mailbox-"));
  return { project, dir: join(project, "work", "mailbox") };
};

const request = (job: AskRequest["job"], attempt = 0): AskRequest => ({
  run_id: "r1",
  job,
  attempt,
  parts: [{ text: "hi" }],
  refused: null,
});

const answer = (dir: string, id: string, body: object) => {
  mkdirSync(join(dir, "answers"), { recursive: true });
  writeFileSync(join(dir, "answers", `${id}.json`), JSON.stringify(body));
};

// A need with no answer never settles; it is on record once it is waiting. Wait for that, not for a fixed time.
const onRecord = (box: Mailbox, ...ids: string[]) =>
  vi.waitFor(() => expect([...box.waiting.keys()]).toEqual(expect.arrayContaining(ids)));

describe("Mailbox", () => {
  it("writes a need it has no answer for and leaves it waiting", async () => {
    const { project, dir } = fresh();
    const box = new Mailbox(dir, project);
    const asked = box.need("cutout", "p4", {
      input: box.inProject(join(project, "work", "a.mp4")),
    });
    let answered = false;
    void asked.then(() => (answered = true));
    await onRecord(box, "cutout-p4");
    expect(answered).toBe(false);
    expect([...box.waiting]).toEqual([["cutout-p4", "cutout"]]);
    const need = JSON.parse(readFileSync(join(dir, "needs", "cutout-p4.json"), "utf8"));
    expect(need).toMatchObject({
      id: "cutout-p4",
      kind: "cutout",
      label: "p4",
      input: join("work", "a.mp4"),
    });
  });

  it("names a need the same in every round, whatever order the needs come in", async () => {
    const { project, dir } = fresh();
    const one = new Mailbox(dir, project);
    void one.need("ask", "fit 2 a0", {});
    void one.need("ask", "fit 1 a0", {});
    await onRecord(one, "ask-fit-1-a0", "ask-fit-2-a0");
    const two = new Mailbox(dir, project);
    void two.need("ask", "fit 1 a0", {});
    void two.need("ask", "fit 2 a0", {});
    await onRecord(two, "ask-fit-1-a0", "ask-fit-2-a0");
    expect([...one.waiting.keys()].sort()).toEqual([...two.waiting.keys()].sort());
  });

  it("answers at once from the answer the server wrote, and does not ask it again", async () => {
    const { project, dir } = fresh();
    answer(dir, "ask-plan-a0", { text: "{}" });
    const box = new Mailbox(dir, project);
    expect(await box.need("ask", "plan a0", {})).toEqual({ text: "{}" });
    expect(box.waiting.size).toBe(0);
    expect(existsSync(join(dir, "needs", "ask-plan-a0.json"))).toBe(false);
  });

  it("is stuck only once something waits and no local work has gone on for a while", async () => {
    const { project, dir } = fresh();
    const box = new Mailbox(dir, project);
    expect(box.stuck(0)).toBe(false);
    void box.need("ask", "plan a0", {});
    await onRecord(box, "ask-plan-a0");
    let release = () => {};
    const working = busyWith(() => new Promise<void>((go) => (release = go)));
    expect(box.stuck(0)).toBe(false);
    release();
    await working;
    expect(box.stuck(0)).toBe(true);
    expect(box.stuck(60_000)).toBe(false);
  });
});

describe("MailboxAsker", () => {
  it("asks under the run's label and attempt, with how long the run waits", async () => {
    const { project, dir } = fresh();
    const box = new Mailbox(dir, project);
    const asker = new MailboxAsker(box);
    // The need carries what is left of the job's time, counted from when the job was first asked:
    // with the clock held still, all of it.
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    try {
      void asker.ask(request("fit", 1), undefined, { label: "fit 3", withinMs: 50_000 });
      await onRecord(box, "ask-fit-3-a1");
    } finally {
      now.mockRestore();
    }
    const need = JSON.parse(readFileSync(join(dir, "needs", "ask-fit-3-a1.json"), "utf8"));
    expect(need).toMatchObject({
      kind: "ask",
      within_ms: 50_000,
      request: { job: "fit", attempt: 1 },
    });
  });

  it("reads the service's answer the server wrote", async () => {
    const { project, dir } = fresh();
    answer(dir, "ask-plan-a0", {
      text: '{"placements": []}',
      model: "m",
      attempt: 0,
      last: false,
      usage: { input_tokens: 3, output_tokens: 4 },
      credits: 1,
      asked_twice: false,
      stop_reason: "end_turn",
    });
    const asker = new MailboxAsker(new Mailbox(dir, project));
    const got = await asker.ask(request("plan"), undefined, { label: "plan" });
    expect(got).toMatchObject({
      text: '{"placements": []}',
      model: "m",
      usage: { input_tokens: 3 },
    });
  });

  it("stops the run on a failure the person must act on, and fails only the one call on a late answer", async () => {
    const { project, dir } = fresh();
    answer(dir, "ask-plan-a0", { error: { code: "insufficient_credits", message: "no credits" } });
    answer(dir, "ask-fit-1-a0", { error: { code: "late", message: "no answer within 50 s" } });
    const asker = new MailboxAsker(new Mailbox(dir, project));
    await expect(asker.ask(request("plan"), undefined, { label: "plan" })).rejects.toBeInstanceOf(
      AskError,
    );
    const late = asker.ask(request("fit"), undefined, { label: "fit 1" });
    await expect(late).rejects.toThrow("no answer within 50 s");
    await expect(late).rejects.not.toBeInstanceOf(AskError);
  });
});

describe("MailboxAsker with the service in reach", () => {
  const said = {
    text: "{}",
    model: "m",
    attempt: 0,
    last: false,
    usage: { input_tokens: 1, output_tokens: 2 },
    credits: null,
    asked_twice: false,
    stop_reason: "end_turn",
  };

  it("asks the service itself, writes no need, and the next round reads the answer back without asking again", async () => {
    const { project, dir } = fresh();
    const direct = { ask: vi.fn(async () => said) };
    const one = new Mailbox(dir, project);
    const got = await new MailboxAsker(one, direct).ask(request("plan"), undefined, {
      label: "plan",
    });
    expect(got).toMatchObject({ text: "{}", model: "m" });
    expect(one.waiting.size).toBe(0);
    expect(existsSync(join(dir, "needs"))).toBe(false);
    const again = await new MailboxAsker(new Mailbox(dir, project), direct).ask(
      request("plan"),
      undefined,
      {
        label: "plan",
      },
    );
    expect(again).toMatchObject({ text: "{}" });
    expect(direct.ask).toHaveBeenCalledTimes(1);
  });

  it("keeps no answer for a call the service refused, so a later round asks it again", async () => {
    const { project, dir } = fresh();
    const direct = {
      ask: vi.fn(async () => Promise.reject(new AskError("insufficient_credits", "no credits"))),
    };
    const asker = new MailboxAsker(new Mailbox(dir, project), direct);
    await expect(asker.ask(request("plan"), undefined, { label: "plan" })).rejects.toBeInstanceOf(
      AskError,
    );
    expect(existsSync(join(dir, "answers", "ask-plan-a0.json"))).toBe(false);
  });
});

describe("failureIn", () => {
  it("is null for an answer without an error", () => {
    expect(failureIn({ ok: true })).toBeNull();
  });
});
