import type { CDPSession, Page, Protocol } from "puppeteer-core";

const WORLD = "hyperframes-play-record";

interface World {
  session: CDPSession;
  frame: string;
  made: { id: number; frame: string; origin: string }[];
}

const worlds = new WeakMap<Page, World>();

/** Runs `source` in every document the page opens from now on, in the world the page's scripts cannot reach. */
export async function runInOwnWorld(page: Page, source: string): Promise<void> {
  const session = await page.createCDPSession();
  const made: World["made"] = [];
  session.on("Runtime.executionContextCreated", ({ context }) => {
    const frame: unknown = context.auxData?.frameId;
    if (context.name === WORLD && typeof frame === "string")
      made.push({ id: context.id, frame, origin: context.origin });
  });
  await session.send("Page.enable");
  await session.send("Runtime.enable");
  const { frameTree } = await session.send("Page.getFrameTree");
  await session.send("Page.addScriptToEvaluateOnNewDocument", { source, worldName: WORLD });
  worlds.set(page, { session, frame: frameTree.frame.id, made });
}

/** Undefined unless the page kept one document of its own origin for as long as the world ran in it. */
export async function readOwnWorld(page: Page, expression: string): Promise<unknown> {
  const world = worlds.get(page);
  if (!world || !URL.canParse(page.url())) return undefined;
  const origin = new URL(page.url()).origin;
  const ours = world.made.filter((one) => one.frame === world.frame && one.origin === origin);
  if (ours.length !== 1 || !ours[0]) return undefined;
  const answer = await world.session
    .send("Runtime.evaluate", { expression, contextId: ours[0].id, returnByValue: true })
    .catch(() => undefined);
  return answer && !answer.exceptionDetails ? answer.result.value : undefined;
}

type RootType = Protocol.DOM.ShadowRootType;

const rootsUnder = (node: Protocol.DOM.Node): RootType[] =>
  [
    ...(node.shadowRoots ?? []),
    ...(node.children ?? []),
    ...(node.contentDocument ? [node.contentDocument] : []),
  ].flatMap((inner) => [
    ...(inner.shadowRootType ? [inner.shadowRootType] : []),
    ...rootsUnder(inner),
  ]);

/** The kind of each shadow root the page's documents hold now, Chrome's own included; undefined when Chrome cannot say. */
export async function shadowRootsIn(page: Page): Promise<RootType[] | undefined> {
  const world = worlds.get(page);
  const tree = await world?.session
    .send("DOM.getDocument", { depth: -1, pierce: true })
    .catch(() => undefined);
  await world?.session.send("DOM.disable").catch(() => undefined);
  return tree && rootsUnder(tree.root);
}
