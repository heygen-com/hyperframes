// Provider registry — the v2 contract.
//
// Each media type maps to an ORDERED list of provider entries. Providers are
// tried in order; the first to return a non-null result wins, which keeps
// resolution deterministic (same request -> same provider -> same file ->
// reproducible renders). HeyGen is first for the types it serves.
//
// An entry exposes any of three capability methods — search / generate /
// process — plus { name }. media-use holds no keys; each external tool owns its
// own auth. Providers, by type:
//   - HyperFrames sign-in: catalog search for music and sound effects (heygen CLI without one)
//   - heygen CLI: catalog search for images and icons
//     (free; the heygen CLI owns that sign-in)
//   - HeyGen voice and avatar video: made by the HyperFrames CLI's own
//     `media-use generate` (HyperFrames sign-in, pricing, credit limit and job
//     log), so a resolve and a direct generate cost and bill the same way
//   - Openverse: free, keyless sound effects (CC0 / CC BY), with the bundled
//     library as the offline fallback
//   - mflux: local FLUX-class image gen, spec-selected to the machine's RAM
//     (free, private, offline once cached)
//   - codex CLI: image gen on the user's ChatGPT sub — the better-quality upsell
//     and the fallback when no local model fits
//   - Kokoro (via the hyperframes CLI): local voiceover, free/private fallback
//     when HeyGen credentials are absent or --local-only is requested
//
// Generation is local-first, cloud-upsell. `ctx.provider` forces one provider
// (e.g. "make an image with codex").

import { bgmProvider } from "./bgm-provider.mjs";
import { heygenSfxProvider, OPENVERSE_SFX_PROVIDER, sfxProvider } from "./sfx-provider.mjs";
import { bundledSfxProvider } from "./bundled-sfx-provider.mjs";
import { imageProvider, iconProvider } from "./image-provider.mjs";
import { brandProvider } from "./brand-provider.mjs";
import { thesvgSearch, githubAvatarSearch, faviconSearch } from "./logo-provider.mjs";
import { heygenTtsGenerate, heygenVideoGenerate } from "./heygen-generate.mjs";
import { pixelDojoGenerator } from "./pixeldojo-provider.mjs";
import { ltxVideoGenerate } from "./ltx-video-provider.mjs";
import { localTtsGenerate } from "./tts-local-provider.mjs";
import { codexImageGenerate } from "./codex-provider.mjs";
import { mfluxImageGenerate } from "./mflux-provider.mjs";

// Provider markers: `network` = hits a remote service (skipped by --local-only).
// `paid` = may cost HyperFrames credits (documentation for the agent's cost
// judgment, X4: agent-initiated paid should confirm). HeyGen catalog SEARCH is
// free; HeyGen voice and avatar video are priced and billed by `media-use generate`.
const A = (name, caps) => ({ name, ...caps }); // local, free
const N = (name, caps) => ({ name, network: true, ...caps }); // remote, free
const P = (name, caps) => ({ name, network: true, paid: true, ...caps }); // remote, paid

// HeyGen first. All remote providers are skipped by --local-only.
const REGISTRY = {
  bgm: [N("heygen.audio.sounds", { search: bgmProvider.search })],
  sfx: [
    N("heygen.audio.sounds", { search: heygenSfxProvider.search }),
    N(OPENVERSE_SFX_PROVIDER, { search: sfxProvider.search }),
    A("bundled.sfx", { search: bundledSfxProvider.search }),
  ],
  image: [
    N("heygen.asset.search", { search: imageProvider.search }),
    // Catalog miss -> generate. Local first (best FLUX-class model the machine's
    // RAM can run, spec-selected; free, private, kept under --local-only), then
    // the codex CLI on the user's ChatGPT sub as the better-quality upsell and
    // the fallback when no local model fits.
    A("mflux.local", { generate: mfluxImageGenerate }),
    N("codex.image_gen", { generate: codexImageGenerate }),
    P("pixeldojo.image", { generate: pixelDojoGenerator("image") }),
  ],
  icon: [N("heygen.asset.search", { search: iconProvider.search })],
  logo: [
    // Official brand marks: theSVG first, then GitHub org avatar and favicon
    // for the brands it lacks. HeyGen asset search is deliberately absent — it
    // returns generic look-alike icons for brand queries. All free, all
    // network → --local-only leaves only the cache rungs.
    N("thesvg", { search: thesvgSearch }),
    N("github.avatar", { search: githubAvatarSearch }),
    N("favicon.ddg", { search: faviconSearch }),
  ],
  voice: [
    // HeyGen TTS first, through `media-use generate`: it spends HyperFrames
    // credits, so it stays `paid` (X4 confirm-before-call). --local-only skips
    // it and keeps Kokoro as the private/offline fallback; a refusal or a
    // missing sign-in also falls through to Kokoro.
    P("heygen.tts", { generate: heygenTtsGenerate }),
    A("kokoro.local", { generate: localTtsGenerate }),
  ],
  video: [
    // HeyGen avatar video first, through `media-use generate` on Avatar 6 with
    // the person's own look (--avatar-id); without one it makes nothing and LTX
    // is the local fallback. --local-only skips it.
    P("heygen.video", { generate: heygenVideoGenerate }),
    A("ltx.local", { generate: ltxVideoGenerate }),
    P("pixeldojo.video", { generate: pixelDojoGenerator("video") }),
  ],
  brand: [
    // Local design spec, not heygen — reads frame.md / design.md tokens.
    A("design_spec", { search: brandProvider.search }),
  ],
  grade: [
    // Local deterministic cascade handled by resolve.mjs so grade records can
    // carry an inline block as well as an optional frozen .cube file.
    A("color_grade.local", { search: async () => null, generate: async () => null }),
  ],
  lut: [
    // Lower-level local LUT generation/freezing path handled by resolve.mjs.
    A("cube_lut.local", { search: async () => null, generate: async () => null }),
  ],
};

function listFor(type) {
  const list = REGISTRY[type];
  if (!list) throw new Error(`unknown media type: ${type}`);
  return list;
}

/** Ordered providers for a type. */
export function getProviders(type) {
  return listFor(type);
}

/** All declared media types. */
export function listTypes() {
  return Object.keys(REGISTRY);
}

/** Provider names available for a type, in cascade order (for --provider validation). */
export function providerNamesFor(type) {
  return listFor(type).map((p) => p.name);
}

/**
 * name -> cost tier ("local" | "network_free" | "network_paid") over a collection
 * of ordered provider lists, i.e. the A / N / P distinction the constructors above
 * already declare. Exported so the conflict rule below is testable against a
 * fixture; production reads the REGISTRY-wide index built from it.
 *
 * A name declared under two media types must carry the same tier in both. If it
 * didn't, "did this resolve cost credit" would depend on which type happened to
 * serve it, and the telemetry property would mean nothing — so this throws at
 * import rather than silently picking one.
 */
export function buildProviderTierIndex(providerLists) {
  const tiers = new Map();
  for (const list of providerLists) {
    for (const p of list) {
      const tier = p.paid ? "network_paid" : p.network ? "network_free" : "local";
      const prior = tiers.get(p.name);
      if (prior && prior !== tier)
        throw new Error(
          `provider "${p.name}" is declared ${prior} under one media type and ${tier} under another`,
        );
      tiers.set(p.name, tier);
    }
  }
  return tiers;
}

const PROVIDER_TIERS = buildProviderTierIndex(Object.values(REGISTRY));

/**
 * Cost tier of a provider by name, or undefined for a name the registry doesn't
 * declare. The registry stays the single owner of "does this cost credit", so
 * dashboards and callers never re-derive it from provider-name string matching.
 */
export function providerTierFor(name) {
  return PROVIDER_TIERS.get(name);
}

/**
 * Does an override token (full name like "codex.image_gen" or a prefix like
 * "codex") match any provider declared for the type? Same match rule as
 * runProviders, so validation and dispatch never disagree.
 */
export function providerMatches(type, want) {
  return providerNamesFor(type).some((n) => n === want || n.startsWith(`${want}.`));
}

/**
 * Back-compat shim for the v1 single-provider API. Returns the first declared
 * provider for the type (tagged with `type`); throws for an unknown type.
 * Kept for v1 callers only — new code should use getProviders/runCapability.
 */
export function getProvider(type) {
  const first = listFor(type)[0] || {};
  return { ...first, type };
}

/**
 * Run a capability across an explicit ordered provider list. Tries each in
 * order, returns the first non-null result, skips providers that don't expose
 * the capability. Pure over its input — the unit-testable core of the cascade.
 *
 * Offline guard: a `network` provider is skipped when `ctx.localOnly` is set —
 * unconditionally, even under a `ctx.provider` override. --local-only is a hard
 * safety flag: it must never make a network call. Forcing a network provider
 * while offline yields a clean miss (the caller explains the conflict), never a
 * silent network request.
 * Provider override: `ctx.provider` (a full name like "codex.image_gen" or a
 * prefix like "codex") pins resolution to matching providers only — this is how
 * a user "make an image WITH codex" forces the upsell instead of taking the
 * free-first default.
 */
export async function runProviders(providers, capability, intent, ctx) {
  const want = ctx?.provider;
  for (const p of providers) {
    if (want && p.name !== want && !p.name.startsWith(`${want}.`)) continue;
    if (p.network && ctx?.localOnly) continue; // --local-only wins, even over --provider
    const fn = p[capability];
    if (typeof fn !== "function") continue;
    const res = await fn(intent, ctx);
    if (res) return res;
  }
  return null;
}

/** Run a capability over the providers for a type (deterministic, heygen-first). */
export async function runCapability(type, capability, intent, ctx) {
  return runProviders(getProviders(type), capability, intent, ctx);
}
