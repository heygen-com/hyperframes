// @ts-check
import { createHash } from "node:crypto";
import {
  decodeTextHonoringBom,
  isUnresolvedAssetPlaceholder,
} from "@hyperframes/parsers/asset-resolution";
import { mountedAsset } from "./variableAssets.mjs";
import { collectAssetReferences } from "./assetReferences.mjs";

/** @typedef {import("./types.js").Found} Found @typedef {import("./types.js").Walk} Walk */
/** Extra discovery for a host that selects files: roots beyond index.html, more sources to scan, and each source read.
 * @typedef {{ roots: Iterable<string>, inspectSource: (path: string) => boolean,
 *   observe: (path: string, text: string) => void }} DiscoveryOptions */
class GraphIncomplete extends Error {}
const PROJECT = "https://project.invalid";
const entryUrl = new URL("index.html", PROJECT);
const sourcePath = /\.(?:html?|svg|css|[cm]?js)$/i;
const scriptPath = /\.[cm]?js$/i;
const maxSourceBytes = 16 * 1024 * 1024;
const maxGraphBytes = 64 * 1024 * 1024;
const maxReferences = 100_000;
/** Script references use either the module URL or the importing document's base URL. */
const importingDocument = new URL("https://document.invalid");

/** @param {string} path */
const urlOf = (path) => new URL(path.split("/").map(encodeURIComponent).join("/"), PROJECT);

/** What every lookup shares. `missing` is there only for a host that selects files.
 * @typedef {{ files: ReadonlyMap<string, Found>, directories: Walk["directoryEntries"], budget: Budget,
 *   previewBase: URL, missing: Set<string> | undefined }} Graph */

/** The project path a reference names, or null for anything outside the project.
 * @param {string} value @param {URL} base */
function projectPath(value, base) {
  if (!value || /^(?:[?#]|[a-z][a-z\d+.-]*:|[/\\]{2})/i.test(value)) return null;
  try {
    const url = new URL(value, base);
    if (url.origin !== PROJECT || /%2f|%5c/i.test(url.pathname)) return null;
    return decodeURIComponent(url.pathname.slice(1));
  } catch {
    return null; // A malformed URL cannot name an inventory entry.
  }
}

/** Resolve against the inventory of regular, portable files; a reference never grants filesystem access.
 * @param {string} raw @param {URL} base @param {Graph} graph @param {boolean} allowFallback
 * @param {Set<string>} absent */
function referencedPath(raw, base, { files, directories }, allowFallback, absent) {
  const value = raw.trim();
  const path = projectPath(value, base);
  if (path === null) return null;
  if (files.has(path)) return path;
  const fallback = allowFallback ? rootFallback(value, base, files, path, directories) : null;
  if (fallback) return fallback;
  if (path && !path.endsWith("/") && !isUnresolvedAssetPlaceholder(raw)) absent.add(path);
  return null;
}

/** A nested composition can fall back to the root only when its sibling is missing. An entry
 * skipped during capture, including a symlink or pruned directory, shadows the root candidate.
 * @param {string} value @param {URL} base @param {ReadonlyMap<string, Found>} files
 * @param {string} sibling @param {Walk["directoryEntries"]} directories */
function rootFallback(value, base, files, sibling, directories) {
  if (!/\.html?$/i.test(base.pathname) || /^(?:\.{1,2}\/|\/)/.test(value)) return null;
  let directory = "";
  for (const name of sibling.split("/")) {
    const entries = directories.get(directory);
    if (!entries) return null;
    if (!entries.has(name)) {
      const path = decodeURIComponent(new URL(value, PROJECT).pathname.slice(1));
      return files.has(path) ? path : null;
    }
    directory = directory ? directory + "/" + name : name;
  }
  return null;
}

/** @param {string} root @param {Found} file @param {typeof import("./capture.mjs").openListed} openListed */
async function readSource(root, file, openListed) {
  if (file.size > maxSourceBytes)
    throw new GraphIncomplete("Dependency source exceeds the scan limit");
  const handle = await openListed(root, file);
  if (!handle) return null;
  try {
    // Bound the read even if another process grows the file after it was opened.
    const bytes = Buffer.alloc(file.size);
    let at = 0;
    while (at < bytes.length) {
      const { bytesRead } = await handle.read(bytes, at, bytes.length - at, at);
      if (!bytesRead) return null;
      at += bytesRead;
    }
    const after = await handle.stat();
    if (after.mtimeMs !== file.mtimeMs || after.size !== file.size) return null;
    return bytes;
  } finally {
    await handle.close();
  }
}

/** @typedef {import("./assetReferences.mjs").Host & { ordinal: number, source: URL }} Mount
 * @typedef {import("./assetReferences.mjs").Placement} Placement
 * @typedef {import("./alternativeSources.mjs").Alternatives} Alternatives */

/** @typedef {{ value: string, base: URL, optional?: boolean, mount?: Mount, placement?: Placement,
 *   alternatives?: Alternatives }} AssetReference
 * @typedef {{ references: AssetReference[], html: ReturnType<typeof collectAssetReferences> }} Scanned */

/** @param {string} root @param {typeof import("./capture.mjs").openListed} openListed
 * @param {Map<string, string>} hashes @param {DiscoveryOptions} [options] */
function referenceReader(root, openListed, hashes, options) {
  /** @type {Map<string, Scanned>} */
  const cache = new Map();
  let bytesRemaining = maxGraphBytes;
  let referencesRemaining = maxReferences;
  /** @param {Found} file @returns {Promise<Scanned | null>} */
  return async function referencesFor(file) {
    const cached = cache.get(file.path);
    if (cached) return cached;
    bytesRemaining -= file.size;
    if (bytesRemaining < 0)
      throw new GraphIncomplete("Project dependency sources exceed the scan limit");
    const bytes = await readSource(root, file, openListed);
    if (!bytes) return null;
    /** @type {AssetReference[]} */
    const references = [];
    const source = decodeTextHonoringBom(bytes);
    hashes.set(file.path, createHash("sha256").update(bytes).digest("hex"));
    options?.observe(file.path, source);
    const fileUrl = urlOf(file.path);
    /** @type {import("./assetReferences.mjs").Reference} */
    const add = (value, base, host, optional, placement, alternatives) => {
      if (--referencesRemaining < 0)
        throw new GraphIncomplete("Project dependency references exceed the scan limit");
      references.push({
        value,
        base,
        optional,
        placement,
        alternatives,
        ...(host && { mount: { ...host, ordinal: referencesRemaining, source: fileUrl } }),
      });
    };
    let html;
    try {
      if (sourcePath.test(file.path)) {
        html = collectAssetReferences(
          file.path,
          source,
          fileUrl,
          importingDocument,
          add,
          !!options,
        );
      }
    } catch (cause) {
      throw new GraphIncomplete("Cannot resolve authored references", { cause });
    }
    const scanned = { references, html };
    cache.set(file.path, scanned);
    return scanned;
  };
}

/** @typedef {{edges: number, urlCharacters: number}} Budget */

/** @param {Budget} budget @param {number} [characters] */
function spend(budget, characters = 0) {
  budget.urlCharacters -= characters;
  if (--budget.edges < 0 || budget.urlCharacters < 0)
    throw new GraphIncomplete("Project dependency graph exceeds the scan limit");
}

/** Each renderer may resolve this input differently. A present alternative satisfies the reference.
 * @param {string} value @param {URL[]} bases @param {Graph} graph @param {boolean} fallback
 * @param {Set<string>} [missing] */
function* resolvedTargets(value, bases, graph, fallback, missing) {
  /** @type {Set<string>} */
  const absent = new Set();
  const found = new Set();
  for (const base of new Map(bases.map((base) => [base.href, base])).values()) {
    spend(graph.budget, value.length + base.href.length);
    const path = referencedPath(value, base, graph, fallback, absent);
    if (path) found.add(path);
  }
  const [first] = absent;
  if (first && !found.size && bases.every((base) => base.origin === PROJECT)) missing?.add(first);
  yield* found;
}

/** Runtime hoists links from the fetched scene and imports other nodes into the host document.
 * Its src/href and CSS URL rewrite only anchors parent-relative paths to the fetched scene.
 * @param {AssetReference} ref @param {URL} scene @param {URL} host */
function mountedInputBase(ref, scene, host) {
  const raw = ref.value.trim();
  if (ref.placement === "scene") return scene;
  if (ref.placement === "script" && /^(?:\.\.?\/|\/)/.test(raw)) return scene;
  if (ref.placement === "rebase-parent" && (raw.startsWith("../") || raw === "..")) return scene;
  return host;
}

/** @param {AssetReference} ref @param {URL} context @param {Found} file @param {URL} previewBase */
function resourceBases(ref, context, file, previewBase) {
  // The compiler always loads mounts from the project root; the live runtime fetches from the host.
  if (ref.mount) return [previewBase, entryUrl];
  if (ref.base === importingDocument) return [context, previewBase];
  if (file.path === "index.html" || !/\.html?$/i.test(file.path)) return [context];
  const scene = urlOf(file.path);
  // A scene's own <base> applies to its standalone document, then disappears when its nodes are mounted.
  return [context, scene, mountedInputBase(ref, scene, previewBase)];
}

/** @param {string} value @param {URL[]} bases */
function externalCandidate(value, bases) {
  if (isUnresolvedAssetPlaceholder(value)) return false;
  return bases.some((base) => {
    try {
      const url = new URL(value, base);
      return (
        (url.protocol === "data:" && url.pathname.includes(",")) ||
        (/^https?:$/.test(url.protocol) && url.origin !== PROJECT)
      );
    } catch {
      return false;
    }
  });
}

/** @typedef {{ file: Found, documentUrl: URL, mount?: Mount, pageBase?: URL, required: boolean }} Visit
 * @typedef {{ path: string, documentUrl: URL, mount?: Mount, pageBase?: URL, required: boolean }} Target
 * @typedef {{ satisfied: boolean, absent: Set<string> | undefined }} Choice */

/** Where a reference's absent file is noted: with its alternatives, on its own, or nowhere.
 * @param {AssetReference} ref @param {URL[]} bases @param {Set<string> | undefined} missing
 * @param {Map<Alternatives, Choice>} choices @returns {Choice} */
function choiceOf(ref, bases, missing, choices) {
  const { alternatives } = ref;
  if (!missing || !alternatives) return { satisfied: false, absent: missing };
  const known = choices.get(alternatives);
  const choice = known ?? { satisfied: !!alternatives.satisfied, absent: new Set() };
  choices.set(alternatives, choice);
  choice.satisfied ||= externalCandidate(ref.value, bases);
  return choice;
}

/** @param {AssetReference} ref @param {Visit} visit @param {Graph} graph
 * @param {Map<Alternatives, Choice>} choices @returns {Generator<Target>} */
function* referenceTargets(ref, { file, documentUrl, required }, graph, choices) {
  const { missing, previewBase } = graph;
  const context = ref.base === importingDocument ? documentUrl : ref.base;
  const bases = missing ? resourceBases(ref, context, file, previewBase) : [context];
  const mustFind = required && !ref.optional;
  const choice = choiceOf(ref, bases, mustFind ? missing : undefined, choices);
  for (const path of resolvedTargets(
    ref.value,
    bases,
    graph,
    !missing || !ref.mount,
    choice.absent,
  )) {
    choice.satisfied = true;
    yield {
      path,
      mount: ref.mount,
      required: mustFind,
      documentUrl: /\.html?$/i.test(file.path) ? context : documentUrl,
    };
  }
}

/** @param {AssetReference[]} references @param {Visit} visit @param {Graph} graph */
function* targets(references, visit, graph) {
  /** @type {Map<Alternatives, Choice>} */
  const choices = new Map();
  for (const ref of references) yield* referenceTargets(ref, visit, graph, choices);
  for (const { satisfied, absent = [] } of choices.values()) {
    if (!satisfied) for (const path of absent) graph.missing?.add(path);
  }
}

/** @param {Scanned} scanned @param {Visit} visit @param {URL} base @param {Graph} graph */
function* mountedTargets({ html }, { mount, required }, base, graph) {
  if (!mount || !html?.mediaSlots) return;
  const { missing, previewBase } = graph;
  const bases = missing ? [base, mount.source, previewBase] : [base];
  for (const [id, value] of Object.entries(mount.values)) {
    const raw = mountedAsset(html.mediaSlots, mount.id, id, value);
    if (raw) yield* resolvedTargets(raw, bases, graph, false, required ? missing : undefined);
    else spend(graph.budget);
  }
}

/** Mounts load beside the host document, so its base is theirs in the preview.
 * @param {Scanned} scanned @param {Visit} visit @param {Graph} graph */
function followHostBase({ html }, { file }, graph) {
  if (file.path === "index.html" && html) graph.previewBase = html.base;
}

/** Every file one source leads to. @param {Scanned} scanned @param {Visit} visit @param {Graph} graph
 * @returns {Generator<Target>} */
function* sourceTargets(scanned, visit, graph) {
  followHostBase(scanned, visit, graph);
  const pageBase = visit.pageBase ?? scanned.html?.base ?? visit.documentUrl;
  for (const path of mountedTargets(scanned, visit, pageBase, graph))
    yield { path, documentUrl: pageBase, required: visit.required };
  for (const target of targets(scanned.references, visit, graph))
    yield graph.missing
      ? { ...target, pageBase: target.mount && target.documentUrl }
      : { ...target, pageBase: target.mount && pageBase, required: true };
}

/** One visit per way a source can resolve its own references. @param {Target} target */
function visitKey({ path, documentUrl, mount, pageBase }) {
  if (mount) return JSON.stringify([path, mount.ordinal, pageBase?.href]);
  return scriptPath.test(path) ? JSON.stringify([path, documentUrl.href]) : path;
}

/** The sources still to read; every file reached lands in `needed`.
 * @param {ReadonlyMap<string, Found>} files @param {Set<string>} needed @param {DiscoveryOptions} [options] */
function sourceQueue(files, needed, options) {
  const requiredSources = new Set();
  const optionalSources = new Set();
  /** @type {Visit[]} */
  const pending = [];
  /** @param {Target} target */
  const enqueue = (target) => {
    const { path, required } = target;
    const file = files.get(path);
    if (!file) return;
    needed.add(path);
    if (!sourcePath.test(path) && !options?.inspectSource(path)) return;
    const key = visitKey(target);
    if (requiredSources.has(key) || (!required && optionalSources.has(key))) return;
    (required ? requiredSources : optionalSources).add(key);
    pending.push({ ...target, file });
  };
  const roots = new Set(options?.roots);
  roots.delete("index.html");
  for (const path of roots) enqueue({ path, documentUrl: urlOf(path), required: true });
  // Last in, first read: every nested mount then sees the host document's preview base.
  enqueue({ path: "index.html", documentUrl: entryUrl, required: true });
  return { pending, enqueue };
}

/** @param {Pick<Walk, "files">} walk @param {DiscoveryOptions} options */
function absentRoots({ files }, { roots }) {
  const present = new Set(files.map(({ path }) => path));
  return ["index.html", ...roots].filter((path) => !present.has(path));
}

/** @param {string} root @param {Pick<Walk, "files"|"directoryEntries">} walk
 * @param {typeof import("./capture.mjs").openListed} openListed @param {DiscoveryOptions} [options] */
export async function compositionDependencies(root, walk, openListed, options) {
  /** @type {Map<string, string>} */
  const hashes = new Map();
  /** @type {Set<string>} */
  const missing = new Set(options && absentRoots(walk, options));
  /** @type {{path: string, problem: "changed"|"unreadable"}[]} */
  const problems = [];
  let opaque = false;
  /** @type {Set<string>} */
  const needed = new Set();
  /** @type {Graph} */
  const graph = {
    files: new Map(walk.files.map((file) => [file.path, file])),
    directories: walk.directoryEntries,
    budget: { edges: maxReferences, urlCharacters: maxGraphBytes },
    previewBase: entryUrl,
    missing: options && missing,
  };
  const { pending, enqueue } = sourceQueue(graph.files, needed, options);
  const referencesFor = referenceReader(root, openListed, hashes, options);

  for (let visit = pending.pop(); visit; visit = pending.pop()) {
    const { path } = visit.file;
    try {
      const scanned = await referencesFor(visit.file);
      if (!scanned) {
        problems.push({ path, problem: "changed" });
        break;
      }
      for (const target of sourceTargets(scanned, visit, graph)) enqueue(target);
    } catch (error) {
      if (options && error instanceof GraphIncomplete) opaque = true;
      else problems.push({ path, problem: "unreadable" });
      break;
    }
  }
  return { needed, hashes, missing, problems, opaque };
}

/** Keep reachable hidden dependencies and the hashes of the exact bytes used for discovery.
 * @param {string} root @param {Walk} walk @param {typeof import("./capture.mjs").openListed} openListed */
export async function retainReferencedFiles(root, walk, openListed) {
  if (!walk.files.some((file) => file.include_hidden)) return new Map();
  const { needed, hashes, problems } = await compositionDependencies(root, walk, openListed);
  walk.problems.push(...problems);
  walk.files = walk.files.filter((file) => !file.include_hidden || needed.has(file.path));
  return hashes;
}
