import { statOrNull } from "./projectDisk.js";

// A page whose clip was rewritten keeps refilling its copy's old address (hf-rev) until it reloads: give it that copy.
interface GivenCopy {
  rev: string;
  path: string;
  contentType: string;
}

const MAX_ADDRESSES = 256;
const givenByAddress = new Map<string, GivenCopy>();

export const copyAddress = (
  file: string,
  variant: string,
  box: string | undefined,
  light: boolean,
) => [file, variant, box ?? "", light ? "light" : ""].join("\0");

export function rememberGivenCopy(address: string, copy: GivenCopy): void {
  givenByAddress.delete(address);
  givenByAddress.set(address, copy);
  if (givenByAddress.size > MAX_ADDRESSES) {
    givenByAddress.delete(givenByAddress.keys().next().value!);
  }
}

export async function copyGivenUnderOldRev(
  address: string,
  rev: string,
): Promise<GivenCopy | null> {
  const copy = givenByAddress.get(address);
  if (copy?.rev !== rev) return null;
  if ((await statOrNull(copy.path))?.isFile()) return copy;
  if (givenByAddress.get(address) === copy) givenByAddress.delete(address);
  return null;
}
