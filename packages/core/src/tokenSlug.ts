/**
 * THE slug for composition-variable ids → CSS custom-property names. Shared
 * by the figma importer (emits `var(--<slug>, literal)`) and the runtime
 * (defines `--<slug>` from declared variables) — one function so the two
 * sides can never drift. The slug is lossy (case-folded, symbol runs
 * collapse to "-"), so distinct ids CAN collide; callers surface
 * detectSlugCollisions() as a warning rather than silently merging.
 */

export function slugify(name: string): string {
  const collapsed = name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  // Character-scan trim of leading/trailing "-" instead of /^-+|-+$/:
  // CodeQL flags the alternated anchored regex as polynomial ReDoS on
  // adversarial inputs (js/polynomial-redos).
  let start = 0;
  let end = collapsed.length;
  while (start < end && collapsed[start] === "-") start++;
  while (end > start && collapsed[end - 1] === "-") end--;
  const slug = collapsed.slice(start, end);
  return slug.length > 0 ? slug : "node";
}

const NOT_IN_VARIABLE_NAME =
  /(?:[^a-z0-9\p{L}\p{M}\p{Nd}]|(?![a-z])[\p{Script=Latin}\p{Script=Inherited}])+/gu;

/** `slugify`, but other scripts keep their letters. Accented Latin does not: files on disk say `--t-tulo`. */
export function cssVariableName(id: string): string {
  const words = id.normalize("NFC").toLowerCase().split(NOT_IN_VARIABLE_NAME).filter(Boolean);
  return `--${words.join("-") || "node"}`;
}

/**
 * The name an id had while every script but ASCII was dropped (`--figma-primary` for `figma:브랜드/primary`), by id.
 * Components saved then still read it. A name that several of `ids` share is left out: it never told them apart.
 */
export function savedCssVariableNames(ids: Iterable<string>): Map<string, string> {
  const saved = new Map<string, string>();
  const uses = new Map<string, number>();
  for (const id of new Set(ids)) {
    const name = cssVariableName(id);
    const savedName = `--${slugify(id)}`;
    uses.set(name, (uses.get(name) ?? 0) + 1);
    if (savedName === name) continue;
    uses.set(savedName, (uses.get(savedName) ?? 0) + 1);
    saved.set(id, savedName);
  }
  for (const [id, name] of saved) if (uses.get(name) !== 1) saved.delete(id);
  return saved;
}

/** Groups of distinct ids that collapse to the same CSS variable name. */
export function detectSlugCollisions(ids: Iterable<string>): string[][] {
  const bySlug = new Map<string, string[]>();
  for (const id of ids) {
    const slug = cssVariableName(id);
    const group = bySlug.get(slug);
    if (group) {
      if (!group.includes(id)) group.push(id);
    } else {
      bySlug.set(slug, [id]);
    }
  }
  return [...bySlug.values()].filter((g) => g.length > 1);
}
