import { createHmac, randomBytes } from "node:crypto";
import type { HttpBindings } from "@hono/node-server";
import {
  historyReleaseProof,
  sameDigest,
  type HistoryReleaseRequest,
  type PreviewEndpoint,
} from "@hyperframes/core/preview-proof";
import { isHistoryId } from "@hyperframes/studio-server";
import { isLoopbackHost } from "@hyperframes/studio-server/request-identity";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { PreviewHistory, ReleaseAnswer } from "./previewHistory.js";

const PATH = "/__hyperframes_history/release";
const CHALLENGE_LASTS_MS = 10_000;
const MAX_BODY_BYTES = 2_048;

type Answer =
  | ReleaseAnswer
  | { outcome: "refused" }
  | { outcome: "failed" }
  | { outcome: "challenge_required"; challenge: string };

interface Ask extends HistoryReleaseRequest {
  proof: string;
}

/** Single-use challenges of this process; an unanswered one is not stored. */
function createChallenges() {
  const key = randomBytes(32);
  const spent = new Map<string, number>();
  const tagged = (body: string) =>
    `${body}.${createHmac("sha256", key).update(body).digest("hex")}`;
  return {
    issue: () => tagged(`${randomBytes(16).toString("hex")}.${Math.floor(performance.now())}`),
    usable: (challenge: string) => {
      const body = challenge.slice(0, challenge.lastIndexOf("."));
      const issuedAt = Number(body.split(".")[1]);
      return (
        sameDigest(tagged(body), challenge) &&
        performance.now() - issuedAt < CHALLENGE_LASTS_MS &&
        !spent.has(challenge)
      );
    },
    spend: (challenge: string) => {
      const now = performance.now();
      for (const [old, expiresAt] of spent) if (expiresAt <= now) spent.delete(old);
      spent.set(challenge, now + CHALLENGE_LASTS_MS);
    },
  };
}

function isLoopbackAddress(address: string | undefined): boolean {
  const plain = address?.replace(/^::ffff:/i, "") ?? "";
  return isLoopbackHost(plain.includes(":") ? `[${plain}]` : plain);
}

/** Where this server accepted the connection, when it comes from this machine. */
function acceptedOn(c: Context): PreviewEndpoint | null {
  const socket = (c.env as Partial<HttpBindings> | undefined)?.incoming?.socket;
  if (!socket?.localAddress || !socket.localPort) return null;
  if (!isLoopbackAddress(socket.remoteAddress)) return null;
  return { address: socket.localAddress, port: socket.localPort };
}

const namesPort = (host: string, port: number) => Number(/:(\d+)$/.exec(host)?.[1] ?? 80) === port;

function localEndpoint(c: Context): PreviewEndpoint | null {
  const host = c.req.header("host") ?? "";
  const endpoint = acceptedOn(c);
  return endpoint && isLoopbackHost(host) && namesPort(host, endpoint.port) ? endpoint : null;
}

const fromBrowser = (c: Context) =>
  Object.keys(c.req.header()).some((name) => name === "origin" || name.startsWith("sec-fetch-"));

async function askOf(c: Context): Promise<Ask | null> {
  const body: unknown = await c.req.json().catch(() => null);
  if (typeof body !== "object" || body === null) return null;
  const { historyId, holderPid, challenge = "", proof = "" } = body as Record<string, unknown>;
  if (typeof historyId !== "string" || !isHistoryId(historyId)) return null;
  if (typeof holderPid !== "number" || !Number.isSafeInteger(holderPid)) return null;
  if (typeof challenge !== "string" || typeof proof !== "string") return null;
  return { historyId, holderPid, challenge, proof };
}

const say = (c: Context, answer: Answer, status: 200 | 400 | 401 | 403 | 409 | 500) =>
  c.json({ protocol: 1, ...answer }, status, { "Cache-Control": "no-store" });

/** Lets another program of this user take over the project's history: it proves it can read the preview token. */
export function mountHistoryRelease(app: Hono, release: PreviewHistory["release"]): void {
  const challenges = createChallenges();
  app.post(
    PATH,
    (c, next) =>
      c.req.header("x-hyperframes-release") === "1" && !fromBrowser(c) && localEndpoint(c)
        ? next()
        : Promise.resolve(say(c, { outcome: "refused" }, 403)),
    bodyLimit({
      maxSize: MAX_BODY_BYTES,
      onError: (c) => say(c, { outcome: "refused" }, 400),
    }),
    async (c) => {
      const ask = await askOf(c);
      const endpoint = localEndpoint(c);
      if (!ask || !endpoint) return say(c, { outcome: "refused" }, 400);
      if (!ask.proof || !challenges.usable(ask.challenge))
        return say(c, { outcome: "challenge_required", challenge: challenges.issue() }, 401);
      if (!sameDigest(historyReleaseProof(ask, endpoint), ask.proof))
        return say(c, { outcome: "refused" }, 403);
      challenges.spend(ask.challenge);
      const answer = await release(ask).catch(() => null);
      if (!answer) return say(c, { outcome: "failed" }, 500);
      const gave = answer.outcome === "released" || answer.outcome === "releasing";
      return say(c, answer, gave ? 200 : 409);
    },
  );
}
