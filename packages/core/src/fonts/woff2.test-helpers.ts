// A complete header with distinct payloads for tests that trace which face was embedded.
export function woff2Fixture(payload = "font") {
  const extra = Buffer.from(payload, "utf8");
  const totalLength = 48 + extra.length;
  const buf = Buffer.alloc(totalLength);
  buf.writeUInt32BE(0x774f4632, 0); // "wOF2"
  buf.writeUInt32BE(0x00010000, 4); // TrueType flavor
  buf.writeUInt32BE(totalLength, 8); // totalLength
  extra.copy(buf, 48);
  return new Uint8Array(buf);
}
