/** A small zip writer for the tests of the zip readers (the XLSX import, the preview of Office files). */
const enc = new TextEncoder();

async function deflate(data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(new CompressionStream("deflate-raw"))).arrayBuffer());
}

/** A zip file. `declared`: the unpacked size written for every entry (a hostile file lies about it). The reader does not
 *  check the CRC, so it is 0. */
export async function zip(files: Record<string, string | Uint8Array>, opts: { store?: boolean; declared?: number } = {}): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let at = 0;
  for (const [name, content] of Object.entries(files)) {
    const raw = typeof content === "string" ? enc.encode(content) : content;
    const packed = opts.store ? raw : await deflate(raw);
    const nameBytes = enc.encode(name);
    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(8, opts.store ? 0 : 8, true);
    lv.setUint32(18, packed.length, true);
    lv.setUint32(22, opts.declared ?? raw.length, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    const dir = new Uint8Array(46 + nameBytes.length);
    const dv = new DataView(dir.buffer);
    dv.setUint32(0, 0x02014b50, true);
    dv.setUint16(10, opts.store ? 0 : 8, true);
    dv.setUint32(20, packed.length, true);
    dv.setUint32(24, opts.declared ?? raw.length, true);
    dv.setUint16(28, nameBytes.length, true);
    dv.setUint32(42, at, true);
    dir.set(nameBytes, 46);
    parts.push(local, packed);
    central.push(dir);
    at += local.length + packed.length;
  }
  const dirSize = central.reduce((n, c) => n + c.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, central.length, true);
  ev.setUint16(10, central.length, true);
  ev.setUint32(12, dirSize, true);
  ev.setUint32(16, at, true);
  const out = new Uint8Array(at + dirSize + 22);
  let pos = 0;
  for (const p of [...parts, ...central, end]) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}
