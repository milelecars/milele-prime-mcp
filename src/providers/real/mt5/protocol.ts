/**
 * MT5 Web API wire protocol: framing, password hashing, body encoding/parsing.
 *
 * This is the exact protocol proven end-to-end by scripts/mt5-conntest.ts —
 * factored out here so the probe and the real adapter share one implementation
 * and can never drift apart.
 *
 * ---------------------------------------------------------------------------
 * The MT5 "Web API" is NOT HTTP/REST despite the name and the :443 port. It is
 * a raw TCP socket protocol:
 *
 *   - First packet only is prefixed with the ASCII literal "MT5WEBAPI".
 *   - Every packet then carries a 9-byte ASCII header:
 *       bytes 0-3  body length, 4 hex digits
 *       bytes 4-7  packet number, 4 hex digits (server echoes it back)
 *       byte  8    extension flag, "1" = more packets follow, "0" = last
 *   - The body is UTF-16LE, formatted  CMD|KEY=VAL|KEY=VAL|\r\n  optionally
 *     followed by a JSON payload after the \n.
 *   - A zero-length body is a keepalive ping and must be skipped.
 *   - Confidentiality is MT5's own AES-256-OFB negotiated during auth, NOT TLS.
 * ---------------------------------------------------------------------------
 */

import crypto from "node:crypto";

export const FIRST_PACKET_PREFIX = "MT5WEBAPI";
export const PACKET_HEADER_SIZE = 9; // conveniently the same length as the prefix
export const MAX_CLIENT_COMMAND = 16383;

const HASH_CONST = Buffer.from("WebAPI", "ascii");

// ---------------------------------------------------------------- crypto bits

/** MD5( MD5(password as UTF-16LE) || "WebAPI" ) — the MT5 WebAPI password hash. */
export function hashPassword(password: string): Buffer {
  const inner = crypto.createHash("md5").update(Buffer.from(password, "utf16le")).digest();
  return crypto.createHash("md5").update(Buffer.concat([inner, HASH_CONST])).digest();
}

/** Answer to a server or client random challenge: MD5( pwd_hash || bytes(rand) ). */
export function hashPasswordRand(password: string, randHex: string): string {
  const h = crypto.createHash("md5");
  h.update(Buffer.concat([hashPassword(password), Buffer.from(randHex, "hex")]));
  return h.digest("hex");
}

/**
 * MT5's AES-256-OFB. The CRYPT_RAND handed back at auth is folded into 16
 * successive MD5 states; [0]+[1] form the 256-bit key, [2] and [3] are the
 * independent OFB IVs for the send and receive directions.
 */
export class MT5Crypt {
  private readonly key: Buffer;
  private readonly ivs: Buffer[] = [];

  constructor(password: string, cryptRandHex: string) {
    let r = hashPassword(password);
    for (let i = 0; i < 16; i++) {
      const chunk = Buffer.from(cryptRandHex.slice(2 * 16 * i, 2 * 16 * (i + 1)), "hex");
      r = crypto.createHash("md5").update(Buffer.concat([chunk, r])).digest();
      this.ivs.push(r);
    }
    this.key = Buffer.concat([this.ivs[0], this.ivs[1]]);
  }

  private block(b: Buffer): Buffer {
    const c = crypto.createCipheriv("aes-256-ecb", this.key, null);
    c.setAutoPadding(false);
    return Buffer.concat([c.update(b), c.final()]);
  }

  /** OFB keystream XOR. Stateful and order-dependent — one call per packet, in order. */
  private xor(data: Buffer, ivIndex: number): Buffer {
    const out = Buffer.alloc(data.length);
    let k = 16;
    for (let i = 0; i < data.length; i++) {
      if (k >= 16) {
        this.ivs[ivIndex] = this.block(this.ivs[ivIndex]);
        k = 0;
      }
      out[i] = data[i] ^ this.ivs[ivIndex][k];
      k++;
    }
    return out;
  }

  encrypt(d: Buffer) { return this.xor(d, 2); }
  decrypt(d: Buffer) { return this.xor(d, 3); }
}

// ------------------------------------------------------------ packet encoding

/** MT5 body escaping — the separators must survive inside values. */
export function escapeValue(v: string): string {
  return v
    .replace(/\\/g, "\\\\")
    .replace(/=/g, "\\=")
    .replace(/\|/g, "\\|")
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n");
}

export function formatBody(cmd: string, params?: Record<string, string | number>): Buffer {
  const parts: string[] = [cmd];
  if (params) {
    for (const [k, v] of Object.entries(params)) parts.push(`${k}=${escapeValue(String(v))}`);
  }
  parts.push("\r\n");
  return Buffer.from(parts.join("|"), "utf16le");
}

export function formatHeader(bodyLen: number, num: number, flag = 0): Buffer {
  const h = bodyLen.toString(16).padStart(4, "0")
    + num.toString(16).padStart(4, "0")
    + String(flag);
  return Buffer.from(h, "ascii");
}

/** Locate the LF terminating the field line. UTF-16LE, so match <0a 00> on an even offset. */
function findLineFeed(buf: Buffer): number {
  for (let i = 0; i + 1 < buf.length; i += 2) {
    if (buf[i] === 0x0a && buf[i + 1] === 0x00) return i;
  }
  return -1;
}

export interface MT5Response {
  cmd: string;
  params: Record<string, string>;
  retcode: number | null;
  retcodeText: string;
  rawFields: string;
  rawJson: string | null;
}

export function parseResponse(body: Buffer): MT5Response {
  const lf = findLineFeed(body);
  const fieldsBuf = lf === -1 ? body : body.subarray(0, lf);
  const extBuf = lf === -1 ? null : body.subarray(lf + 2);

  const rawFields = fieldsBuf.toString("utf16le").replace(/\r$/, "");
  const tokens = rawFields.split("|").filter((t) => t.length > 0);

  const params: Record<string, string> = {};
  for (const token of tokens.slice(1)) {
    const eq = token.indexOf("=");
    if (eq > 0) params[token.slice(0, eq).toUpperCase()] = token.slice(eq + 1);
  }

  let retcode: number | null = null;
  let retcodeText = "";
  if (params.RETCODE !== undefined) {
    // Format is "<code> <text>", e.g. "0 Done" or "13 Invalid params".
    const sp = params.RETCODE.indexOf(" ");
    retcodeText = params.RETCODE;
    retcode = Number.parseInt(sp === -1 ? params.RETCODE : params.RETCODE.slice(0, sp), 10);
    if (Number.isNaN(retcode)) retcode = null;
  }

  const rawJson = extBuf && extBuf.length > 0 ? extBuf.toString("utf16le") : null;

  return { cmd: tokens[0] ?? "", params, retcode, retcodeText, rawFields, rawJson };
}

/** Parsed JSON payload of a response, or null when the server sent no body. */
export function responseJson<T = unknown>(res: MT5Response): T | null {
  if (!res.rawJson) return null;
  try {
    return JSON.parse(res.rawJson) as T;
  } catch {
    throw new Error(`${res.cmd} returned a non-JSON payload: ${res.rawJson.slice(0, 200)}`);
  }
}

// -------------------------------------------------------------- socket reader

/** Accumulates socket chunks and hands out exactly-N-byte reads. */
export class ByteStream {
  private buf: Buffer = Buffer.alloc(0);
  private want: { n: number; resolve: (b: Buffer) => void; reject: (e: Error) => void } | null = null;
  private failure: Error | null = null;
  private ended = false;

  push(chunk: Buffer) { this.buf = Buffer.concat([this.buf, chunk]); this.pump(); }
  fail(e: Error) { this.failure = e; this.pump(); }
  end() { this.ended = true; this.pump(); }

  private pump() {
    const w = this.want;
    if (!w) return;
    if (this.buf.length >= w.n) {
      this.want = null;
      const out = this.buf.subarray(0, w.n);
      this.buf = this.buf.subarray(w.n);
      w.resolve(out);
      return;
    }
    if (this.failure) { this.want = null; w.reject(this.failure); return; }
    if (this.ended) {
      this.want = null;
      w.reject(new Error(
        `connection closed mid-packet: wanted ${w.n} bytes, had ${this.buf.length}` +
        (this.buf.length > 0 ? ` (partial: ${JSON.stringify(this.buf.toString("latin1").slice(0, 120))})` : "")
      ));
    }
  }

  read(n: number): Promise<Buffer> {
    if (this.want) return Promise.reject(new Error("concurrent read on ByteStream"));
    return new Promise((resolve, reject) => {
      this.want = { n, resolve, reject };
      this.pump();
    });
  }
}
