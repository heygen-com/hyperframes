import { expect, it } from "vitest";
import type { Answer, Asker, AskRequest } from "./ask.js";
import { PLAN_MODEL, PLAN_SYSTEM, PlanDirectAsker, planAnswer, planBody, type Post } from "./planDirect.js";

const request = (over: Partial<AskRequest> = {}): AskRequest => ({
  run_id: "r",
  job: "plan",
  attempt: 0,
  parts: [{ text: "the clip" }, { image: "AAAA" }],
  refused: null,
  ...over,
});

const serviceAnswer: Answer = {
  text: "from the service",
  model: "gemini-4-argon",
  attempt: 0,
  last: false,
  usage: { input_tokens: 1, output_tokens: 1 },
  credits: 3,
  asked_twice: false,
  stop_reason: "end_turn",
};

function recorder(): Asker & { asked: AskRequest[] } {
  const asked: AskRequest[] = [];
  return { asked, ask: async (r) => (asked.push(r), serviceAnswer) };
}

const answering =
  (status: number, body: unknown, sent: string[] = []): Post =>
  async (url, init) => {
    sent.push(url, String(init.body));
    return new Response(JSON.stringify(body), { status });
  };

const sonnet = {
  model: PLAN_MODEL,
  content: [{ type: "text", text: '{"placements":' }, { type: "text", text: "[]}" }],
  usage: { input_tokens: 900, output_tokens: 40 },
  stop_reason: "end_turn",
};
const auth = async () => ({ authorization: "x" });

it("asks Sonnet by name for the plan's first answer, with the service's system prompt, effort and parts", async () => {
  const service = recorder();
  const sent: string[] = [];
  const answer = await new PlanDirectAsker(service, answering(200, sonnet, sent), auth, "https://auto").ask(request());
  expect(answer.text).toBe('{"placements":[]}');
  expect(answer.model).toBe(PLAN_MODEL);
  expect(answer.usage).toEqual({ input_tokens: 900, output_tokens: 40 });
  expect(service.asked).toEqual([]);
  expect(sent[0]).toBe("https://auto/v1/hyperframes/llm/messages");
  const body = JSON.parse(sent[1]!);
  expect(body.system).toBe(PLAN_SYSTEM);
  expect(body.output_config).toEqual({ effort: "low" });
  expect(body.messages[0].content).toEqual([
    { type: "text", text: "the clip" },
    { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "AAAA" } },
  ]);
});

it("goes to the service when the proxy fails, answers without text, or cannot be reached", async () => {
  for (const post of [
    answering(500, { error: "down" }),
    answering(200, { content: [] }),
    (async () => {
      throw new Error("offline");
    }) as Post,
  ]) {
    const service = recorder();
    const answer = await new PlanDirectAsker(service, post, auth, "https://auto").ask(request());
    expect(answer).toBe(serviceAnswer);
    expect(service.asked).toEqual([request()]);
  }
});

it("leaves every other ask to the service: other jobs, later attempts and an answer asked again", async () => {
  const sent: string[] = [];
  for (const r of [
    request({ job: "fit" }),
    request({ attempt: 1 }),
    request({ refused: { answer: "{}", reason: "too few" } }),
  ]) {
    const service = recorder();
    expect(await new PlanDirectAsker(service, answering(200, sonnet, sent), auth, "https://auto").ask(r)).toBe(
      serviceAnswer,
    );
    expect(service.asked).toEqual([r]);
  }
  expect(sent).toEqual([]);
});

it("reads no answer from a body that is not a Messages answer", () => {
  expect(planAnswer(null)).toBeNull();
  expect(planAnswer({ content: [{ type: "thinking", thinking: "hm" }] })).toBeNull();
  expect(planBody(request()).model).toBe(PLAN_MODEL);
});
