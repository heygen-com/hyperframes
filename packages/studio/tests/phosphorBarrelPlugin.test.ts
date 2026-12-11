import { describe, expect, it } from "vitest";
import { rewritePhosphorBarrelImports } from "./phosphorBarrelPlugin";

describe("rewritePhosphorBarrelImports", () => {
  // fails without the fix: bare @phosphor-icons/react imports load all 4,500+ icon modules per isolated test file.
  it("rewrites icons, *Icon aliases, IconContext, and type specifiers to subpath imports", () => {
    const input = `import {
  Gear,
  XIcon,
  CaretDown as Chevron,
  IconContext,
  type Icon,
} from "@phosphor-icons/react";`;
    const output = rewritePhosphorBarrelImports(input);
    expect(output).toContain('import { Gear as Gear } from "@phosphor-icons/react/dist/csr/Gear";');
    expect(output).toContain('import { XIcon as XIcon } from "@phosphor-icons/react/dist/csr/X";');
    expect(output).toContain(
      'import { CaretDown as Chevron } from "@phosphor-icons/react/dist/csr/CaretDown";',
    );
    expect(output).toContain(
      'import { IconContext as IconContext } from "@phosphor-icons/react/dist/lib/context";',
    );
    expect(output).toContain('import type { Icon } from "@phosphor-icons/react";');
    expect(output).not.toMatch(/import\s*\{[^}]*\}\s*from\s*["']@phosphor-icons\/react["']/);
  });

  it("leaves unrelated imports and namespace imports untouched", () => {
    const code = 'import * as Icons from "@phosphor-icons/react";\nimport { foo } from "bar";';
    expect(rewritePhosphorBarrelImports(code)).toBe(code);
  });
});
