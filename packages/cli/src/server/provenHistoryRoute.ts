import { createHmac, randomBytes } from "node:crypto";
import type { HttpBindings } from "@hono/node-server";
import { sameDigest, type PreviewEndpoint } from "@hyperframes/core/preview-proof";
import { isHistoryId } from "@hyperframes/studio-server";
import { isLoopbackHost } from "@hyperframes/studio-server/request-identity";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";

const CHALLENGE_LASTS_MS = 10_000;
const MAX_BODY_BYTES = 2_048;

/** What every proven history request names: the history and the process the caller believes holds it. */
export interface HistoryAsk {
  historyId: string;
  holderPid: number;
}

export interface ProvenHistoryRoute<Extra, Answer extends { outcome: string }> {
  path: string;
  /** Must be "1"; a custom header also makes a browser preflight any cross-site probe. */
  header: string;
  extra(body: Record<string, unknown>): Extra | null;
  proof(
    signed: HistoryAsk & Extra & { challenge: string },
    endpoint: PreviewEndpoint,
  ): string | null;
  /** For a caller already proven to be this user. */
  act(ask: HistoryAsk & Extra): Promise<{ answer: Answer; status: 200 | 409 | 500 }>;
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

function historyAskOf({ historyId, holderPid }: Record<string, unknown>): HistoryAsk | null {
  if (typeof historyId !== "string" || !isHistoryId(historyId)) return null;
  if (typeof holderPid !== "number" || !Number.isSafeInteger(holderPid)) return null;
  return { historyId, holderPid };
}

function answerOf({ challenge = "", proof = "" }: Record<string, unknown>) {
  return typeof challenge === "string" && typeof proof === "string" ? { challenge, proof } : null;
}

async function askOf<Extra>(
  c: Context,
  extra: (body: Record<string, unknown>) => Extra | null,
): Promise<(HistoryAsk & Extra & { challenge: string; proof: string }) | null> {
  const body: unknown = await c.req.json().catch(() => null);
  if (typeof body !== "object" || body === null) return null;
  const fields = body as Record<string, unknown>;
  const [named, answer, more] = [historyAskOf(fields), answerOf(fields), extra(fields)];
  return named && answer && more && { ...more, ...named, ...answer };
}

const say = (c: Context, answer: { outcome: string }, status: 200 | 400 | 401 | 403 | 409 | 500) =>
  c.json({ protocol: 1, ...answer }, status, { "Cache-Control": "no-store" });

/** A request only another program of this user can make: it proves it can read the preview token, over loopback. */
export function mountProvenHistoryRoute<Extra, Answer extends { outcome: string }>(
  app: Hono,
  route: ProvenHistoryRoute<Extra, Answer>,
): void {
  const challenges = createChallenges();
  const refused = { outcome: "refused" };
  app.post(
    route.path,
    (c, next) =>
      c.req.header(route.header) === "1" && !fromBrowser(c) && localEndpoint(c)
        ? next()
        : Promise.resolve(say(c, refused, 403)),
    bodyLimit({
      maxSize: MAX_BODY_BYTES,
      onError: (c) => say(c, refused, 400),
    }),
    async (c) => {
      const ask = await askOf(c, route.extra);
      const endpoint = localEndpoint(c);
      if (!ask || !endpoint) return say(c, refused, 400);
      if (!ask.proof || !challenges.usable(ask.challenge)) {
        const asked = { outcome: "challenge_required", challenge: challenges.issue() };
        return say(c, asked, 401);
      }
      if (!sameDigest(route.proof(ask, endpoint), ask.proof)) return say(c, refused, 403);
      challenges.spend(ask.challenge);
      const { answer, status } = await route.act(ask);
      return say(c, answer, status);
    },
  );
}
