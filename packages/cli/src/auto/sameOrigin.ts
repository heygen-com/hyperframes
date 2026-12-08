import type { HTTPRequest } from "puppeteer-core";
import { pageAddresses } from "./editReach.js";
import { Refused } from "./refused.js";

/** The page asked Chrome for an address off its own origin that it does not write; the request was not sent. */
export class OffOrigin extends Refused {}

type Asked = Pick<HTTPRequest, "url" | "initiator" | "redirectChain">;

export interface OriginGuard {
  allowed: (request: Asked) => boolean;
  check: () => void;
  failed: (err: unknown) => unknown;
}

interface Stack {
  callFrames: { url: string }[];
  parent?: Stack;
}

const framesOf = (stack: Stack | undefined): string[] =>
  stack ? [...stack.callFrames.map((one) => one.url), ...framesOf(stack.parent)] : [];

const keyOf = (address: string) => {
  try {
    return decodeURI(new URL(address).href);
  } catch {
    return address;
  }
};

export function originGuard(html: string, pageUrl: string): OriginGuard {
  const origin = new URL(pageUrl).origin;
  const written = new Set([...pageAddresses(html)].map(keyOf));
  const asked: string[] = [];
  const ownStylesheet = (url: URL) => url.origin === origin && /\.css$/i.test(url.pathname);
  const loadedByWritten = (request: Asked) => {
    const by = request.initiator();
    const from = [by?.url, ...framesOf(by?.stack)].filter((url): url is string => !!url);
    if (!from.length || !from.every((url) => URL.canParse(url))) return false;
    return from.every((url) => written.has(keyOf(url)) || ownStylesheet(new URL(url)));
  };
  /** A library the page writes (GSAP from a CDN, a font sheet) loads its own parts; those count as written too. */
  const writtenByLibrary = (href: string) => written.add(keyOf(href)).size > 0;
  const first = (request: Asked) => request.redirectChain()[0]?.url() ?? request.url();
  const allowed = (request: Asked) => {
    const url = new URL(request.url());
    if (url.origin === origin || ["data:", "about:"].includes(url.protocol)) return true;
    if (written.has(keyOf(url.href)) || written.has(keyOf(first(request)))) return true;
    if (loadedByWritten(request)) return writtenByLibrary(url.href);
    asked.push(url.href);
    return false;
  };
  const refusal = () => {
    const first = asked[0];
    return first
      ? new OffOrigin(
          `the page asked for ${first.slice(0, 120)}, an address off its own origin that it does not write, so the edit is not kept`,
        )
      : null;
  };
  return {
    allowed,
    check: () => {
      const refused = refusal();
      if (refused) throw refused;
    },
    failed: (err) => refusal() ?? err,
  };
}
