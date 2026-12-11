import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { Plugin } from "vite";

const require = createRequire(import.meta.url);
const PHOSPHOR_ROOT = dirname(require.resolve("@phosphor-icons/react/package.json"));
const CSR_DIR = join(PHOSPHOR_ROOT, "dist", "csr");

const NAMED_IMPORT_RE = /import\s*\{([^}]+)\}\s*from\s*["']@phosphor-icons\/react["']\s*;?/g;
const SPECIFIER_RE = /^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/;

function resolveSpecifier(imported: string, local: string): string | null {
  if (imported === "IconContext") {
    return `import { IconContext as ${local} } from "@phosphor-icons/react/dist/lib/context";`;
  }
  if (imported === "IconBase") {
    return `import ${local} from "@phosphor-icons/react/dist/lib/IconBase";`;
  }
  if (existsSync(join(CSR_DIR, `${imported}.es.js`))) {
    return `import { ${imported} as ${local} } from "@phosphor-icons/react/dist/csr/${imported}";`;
  }
  const base = imported.endsWith("Icon") ? imported.slice(0, -4) : "";
  if (base && existsSync(join(CSR_DIR, `${base}.es.js`))) {
    return `import { ${imported} as ${local} } from "@phosphor-icons/react/dist/csr/${base}";`;
  }
  return null;
}

type ParsedPart = { kind: "rewrite" | "value" | "type"; text: string };

function classifyPart(rawPart: string): ParsedPart | null {
  const part = rawPart.trim();
  if (!part) return null;
  if (part.startsWith("type ")) return { kind: "type", text: part.slice(5).trim() };
  const match = SPECIFIER_RE.exec(part);
  if (!match) return { kind: "value", text: "" };
  const imported = match[1]!;
  const line = resolveSpecifier(imported, match[2] ?? imported);
  return line ? { kind: "rewrite", text: line } : { kind: "value", text: part };
}

function rewriteNamedImport(full: string, body: string): string {
  const parts = body
    .split(",")
    .map(classifyPart)
    .filter((p): p is ParsedPart => p !== null);
  if (parts.some((p) => p.kind === "value" && p.text === "")) return full;
  const rewritten = parts.filter((p) => p.kind === "rewrite").map((p) => p.text);
  if (rewritten.length === 0) return full;
  const fallbackValues = parts.filter((p) => p.kind === "value").map((p) => p.text);
  const fallbackTypes = parts.filter((p) => p.kind === "type").map((p) => p.text);
  if (fallbackValues.length > 0) {
    rewritten.push(`import { ${fallbackValues.join(", ")} } from "@phosphor-icons/react";`);
  }
  if (fallbackTypes.length > 0) {
    rewritten.push(`import type { ${fallbackTypes.join(", ")} } from "@phosphor-icons/react";`);
  }
  return rewritten.join("\n");
}

export function rewritePhosphorBarrelImports(code: string): string {
  if (!code.includes("@phosphor-icons/react")) return code;
  return code.replace(NAMED_IMPORT_RE, rewriteNamedImport);
}

/** Rewrites `@phosphor-icons/react` barrel imports to per-icon subpaths during Vitest runs. */
export function phosphorBarrelPlugin(): Plugin {
  return {
    name: "studio-phosphor-barrel-subpaths",
    transform(code, id) {
      if (id.includes("node_modules") || !code.includes("@phosphor-icons/react")) return null;
      const next = rewritePhosphorBarrelImports(code);
      return next !== code ? { code: next, map: null } : null;
    },
  };
}
