export function woff2Fixture(payload = "font") {
  const extra = Buffer.from(payload, "utf8");
  const totalLength = 48 + extra.length;
  const buf = Buffer.alloc(totalLength);
  buf.write("wOF2", 0);
  buf.writeUInt32BE(0x00010000, 4);
  buf.writeUInt32BE(totalLength, 8);
  extra.copy(buf, 48);
  return new Uint8Array(buf);
}
