import { open, type FileHandle } from "node:fs/promises";

const FIXED_FILE_INFO = Buffer.from([0xbd, 0x04, 0xef, 0xfe]);
const SECTION_BYTES = 40;

/** The product version's first number from a Windows program's own resources; undefined where it has none. */
export async function windowsFileVersionMajor(path: string): Promise<number | undefined> {
  let file: FileHandle | undefined;
  try {
    file = await open(path, "r");
    const resources = await resourceSection(file);
    const at = resources?.indexOf(FIXED_FILE_INFO) ?? -1;
    // VS_FIXEDFILEINFO: signature, structure version, file version (two words), then the product version.
    return at < 0 ? undefined : resources!.readUInt32LE(at + 16) >>> 16 || undefined;
  } catch {
    return undefined;
  } finally {
    await file?.close();
  }
}

async function resourceSection(file: FileHandle): Promise<Buffer | undefined> {
  const pe = (await bytes(file, 0x3c, 4)).readUInt32LE(0);
  const header = await bytes(file, pe, 24);
  if (header.toString("latin1", 0, 4) !== "PE\0\0") return undefined;
  const sections = await bytes(
    file,
    pe + 24 + header.readUInt16LE(20),
    header.readUInt16LE(6) * SECTION_BYTES,
  );
  for (let at = 0; at < sections.length; at += SECTION_BYTES)
    if (sections.toString("latin1", at, at + 6) === ".rsrc\0")
      return bytes(file, sections.readUInt32LE(at + 20), sections.readUInt32LE(at + 16));
  return undefined;
}

async function bytes(file: FileHandle, position: number, length: number): Promise<Buffer> {
  const { bytesRead, buffer } = await file.read(Buffer.alloc(length), 0, length, position);
  return buffer.subarray(0, bytesRead);
}
