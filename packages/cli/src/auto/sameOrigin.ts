import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { HTTPRequest } from "puppeteer-core";
import { pageAddresses } from "./editReach.js";
import { Refused } from "./refused.js";

/** The page asked Chrome for an address off its own origin that it does not write; the request was not sent. */
export class OffOrigin extends Refused {}

type Asked = Pick<HTTPRequest, "url" | "initiator" | "redirectChain">;

export interface OriginGuard {
  allowed: (request: Asked) => boolean;
  has: (href: string) => boolean;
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

interface Templates {
  read: () => Promise<string[]>;
  addresses?: Promise<string[]>;
}

const templatesOf = new Map<string, Templates>();

export const useTemplates = (project: string, read: () => Promise<string[]>): void => {
  templatesOf.set(resolve(project), { read });
};

const SAVED_EFFECT = /^auto-p\d+\.html$/;

async function ownPages(project: string): Promise<string[]> {
  const folder = join(project, "compositions");
  const names = await readdir(folder).catch((): string[] => []);
  const own = [
    join(project, "index.html"),
    ...names
      .filter((name) => name.endsWith(".html") && !SAVED_EFFECT.test(name))
      .map((name) => join(folder, name)),
  ];
  return Promise.all(own.map((file) => readFile(file, "utf8").catch(() => "")));
}

/** Off its own origin, what the project's pages and its effects' templates write before any edit. */
export async function addressesKnown(project: string): Promise<Set<string> | undefined> {
  const templates = templatesOf.get(resolve(project));
  if (!templates) return undefined;
  const addresses = (templates.addresses ??= templates
    .read()
    .then((pages) => pages.flatMap((page) => [...pageAddresses(page)])));
  addresses.catch(() => (templates.addresses = undefined));
  const pages = await ownPages(project);
  return new Set([...(await addresses), ...pages.flatMap((page) => [...pageAddresses(page)])]);
}

export async function pagesKnown(project: string): Promise<string[] | undefined> {
  const templates = templatesOf.get(resolve(project));
  if (!templates) return undefined;
  return [...(await templates.read()), ...(await ownPages(project))];
}

export function originGuard(html: string, pageUrl: string, known?: Set<string>): OriginGuard {
  const origin = new URL(pageUrl).origin;
  const before = known && new Set([...known].map(keyOf));
  const written = new Set(
    before && before.size === 0
      ? []
      : [...pageAddresses(html)].map(keyOf).filter((one) => !before || before.has(one)),
  );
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
  const has = (href: string) => {
    if (!URL.canParse(href)) return false;
    const url = new URL(href);
    const whole = keyOf(url.href);
    url.hash = "";
    return (
      url.origin === origin ||
      ["data:", "about:", "blob:"].includes(url.protocol) ||
      written.has(whole) ||
      written.has(keyOf(url.href))
    );
  };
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
    has,
    check: () => {
      const refused = refusal();
      if (refused) throw refused;
    },
    failed: (err) => refusal() ?? err,
  };
}
