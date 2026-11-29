/**
 * Streaming chunked JSON Blob reader and incremental SHA-256 helper.
 * Avoids Chrome's ~512M character string limit where Blob.text() silently resolves empty.
 * Ported 1:1 from Pinako backup-stream.js.
 */

const SMALL_JSON = 256 * 1024 * 1024;
const WINDOW = 8 * 1024 * 1024;

function isWs(c: number): boolean {
  return c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09;
}

export async function readJsonBlob(
  blob: Blob,
  opts?: { small?: number; window?: number }
): Promise<unknown> {
  const threshold = opts?.small !== undefined ? opts.small : SMALL_JSON;
  if (blob.size <= threshold) {
    return JSON.parse(await blob.text());
  }

  const total = blob.size;
  const win = opts?.window || WINDOW;
  let buf = new Uint8Array(0);
  let base = 0;

  async function ensure(i: number): Promise<boolean> {
    if (i >= base && i < base + buf.length) return true;
    if (i >= total) return false;
    base = i;
    buf = new Uint8Array(await blob.slice(i, Math.min(total, i + win)).arrayBuffer());
    return true;
  }

  async function byteAt(i: number): Promise<number> {
    return (await ensure(i)) ? buf[i - base] : -1;
  }

  async function skipWs(i: number): Promise<number> {
    while (isWs(await byteAt(i))) i++;
    return i;
  }

  function fail(what: string, i: number): never {
    throw new SyntaxError(`Backup JSON: ${what} at byte ${i}`);
  }

  async function valueEnd(i: number): Promise<number> {
    const first = await byteAt(i);
    if (first === -1) fail("value expected", i);
    let depth = 0;
    let inStr = false;
    if (first === 0x22) {
      inStr = true;
      i++;
    } else if (first === 0x7b || first === 0x5b) {
      depth = 1;
      i++;
    } else {
      for (
        let c = await byteAt(i);
        c !== -1 && c !== 0x2c && c !== 0x7d && c !== 0x5d && !isWs(c);
        c = await byteAt(++i)
      ) {
        // advance to delimiter
      }
      return i;
    }

    while (await ensure(i)) {
      const end = base + buf.length;
      while (i < end) {
        if (inStr) {
          const rel = i - base;
          const q = buf.indexOf(0x22, rel);
          const b = buf.subarray(rel, q < 0 ? buf.length : q).indexOf(0x5c);
          if (b >= 0) {
            i = base + rel + b + 2;
            continue;
          }
          if (q < 0) {
            i = end;
            continue;
          }
          i = base + q + 1;
          inStr = false;
          if (depth === 0) return i;
          continue;
        }
        const c = buf[i - base];
        i++;
        if (c === 0x22) inStr = true;
        else if (c === 0x7b || c === 0x5b) depth++;
        else if ((c === 0x7d || c === 0x5d) && --depth === 0) return i;
      }
    }
    fail("unterminated value", i);
  }

  async function parseRange(from: number, to: number): Promise<unknown> {
    return JSON.parse(await blob.slice(from, to).text());
  }

  async function readObject(startIdx: number): Promise<Record<string, unknown>> {
    let i = startIdx;
    if ((await byteAt(i)) !== 0x7b) fail("object expected", i);
    const out: Record<string, unknown> = {};
    i = await skipWs(i + 1);
    if ((await byteAt(i)) === 0x7d) return out;

    while (true) {
      i = await skipWs(i);
      if ((await byteAt(i)) !== 0x22) fail("string key expected", i);
      const kEnd = await valueEnd(i);
      const key = String(await parseRange(i, kEnd));
      i = await skipWs(kEnd);
      if ((await byteAt(i)) !== 0x3a) fail("colon expected", i);
      i = await skipWs(i + 1);
      const vEnd = await valueEnd(i);
      out[key] = await parseRange(i, vEnd);
      i = await skipWs(vEnd);
      const sep = await byteAt(i);
      if (sep === 0x2c) {
        i++;
        continue;
      }
      if (sep === 0x7d) return out;
      fail("comma or } expected", i);
    }
  }

  const start = await skipWs(0);
  return readObject(start);
}
