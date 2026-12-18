import { cp } from "node:fs/promises";
if (process.env.HF_SKIP_DTS === "1") process.exit(0);
await cp("src/types", "dist/types", { recursive: true });
await cp("src/hosts.d.ts", "dist/hosts.d.ts");
// Hand-written beside its source, so tsc emits none for it.
await cp("src/signInReturn.d.mts", "dist/signInReturn.d.mts");
await cp("src/ownOriginPageLoad.d.mts", "dist/ownOriginPageLoad.d.mts");

await cp("src/sources/types.d.ts", "dist/sources/types.d.ts");
await cp("src/sources/adapterTypes.d.ts", "dist/sources/adapterTypes.d.ts");
