/**
 * The single shared authenticated MT5 manager socket.
 *
 * The MT5 Web API has no bearer token and no cookie: THE SESSION IS THE SOCKET.
 * Once AUTH_START/AUTH_ANSWER succeed on a connection, that connection stays
 * authenticated until it closes. So the adapter holds exactly one manager
 * socket open and multiplexes every query over it.
 *
 * Three properties this module is responsible for:
 *
 *   1. SERIALIZATION. The wire protocol correlates a response to a request by
 *      an echoed packet number on a single byte stream. Two overlapping
 *      requests would interleave their packets and corrupt the framing for
 *      both, so every request is queued and exactly one is in flight at a time.
 *      Concurrent MCP tool calls are therefore safe by construction.
 *
 *   2. RECONNECTION. A dropped socket loses the authenticated session. Any
 *      transport failure marks the connection dead, and the next request
 *      re-dials and re-authenticates with exponential backoff before running.
 *      A request that failed on a dead socket is retried once on the fresh one.
 *
 *   3. ISOLATION IS NOT THIS MODULE'S JOB. The socket authenticates as the
 *      MANAGER and can see every account on the server. Per-client isolation
 *      lives in the auth gate, which resolves the caller's own login before any
 *      of this is reached. This module is shared transport, nothing more — it
 *      queries whatever login the adapter passes it, so the adapter must only
 *      ever pass the login the gate produced.
 */

import net from "node:net";
import tls from "node:tls";
import crypto from "node:crypto";
import {
  ByteStream, MT5Crypt, FIRST_PACKET_PREFIX, PACKET_HEADER_SIZE, MAX_CLIENT_COMMAND,
  formatBody, formatHeader, parseResponse, hashPasswordRand,
  type MT5Response,
} from "./protocol.js";
import type { ProviderHealth } from "../../interfaces/trading.js";

export type TlsMode = "auto" | "true" | "false";
export type Transport = "plain-tcp" | "tls";

export interface MT5ConnectionOptions {
  /** Scheme is informational only — MT5 WebAPI is a raw socket. host:port is used. */
  baseUrl: string;
  login: string;
  password: string;
  tlsMode?: TlsMode;
  tlsInsecure?: boolean;
  webapiVersion?: string;
  webapiAgent?: string;
  /** "NONE" keeps traffic readable; "AES256OFB" if the server refuses plaintext. */
  cryptMethod?: string;
  timeoutMs?: number;
  /** Re-dial attempts before a request gives up. */
  maxReconnectAttempts?: number;
  /** Idle gap after which the health check pings, keeping the session warm. */
  healthCheckIntervalMs?: number;
  onEvent?: (event: string, detail: string) => void;
}

/**
 * The server understood the request and answered with a non-zero RETCODE.
 * This is a valid protocol response, NOT a transport failure — it must never
 * trigger a reconnect, and callers can branch on `retcode` (e.g. treat
 * "not found" as null rather than an error).
 */
export class MT5CommandError extends Error {
  constructor(readonly command: string, readonly retcode: number | null, readonly retcodeText: string, readonly rawFields: string) {
    super(`${command} returned RETCODE=${retcodeText || String(retcode)}`);
    this.name = "MT5CommandError";
  }
}

/** The socket or the handshake failed. Recoverable by re-dialing. */
export class MT5TransportError extends Error {
  constructor(message: string, readonly cause?: unknown) {
    super(message);
    this.name = "MT5TransportError";
  }
}

/** RETCODE 13 — the server looked and found nothing. Maps to `null`, not an error. */
export const RETCODE_NOT_FOUND = 13;

/**
 * Cheapest authenticated round trip the server supports, used to prove a
 * pooled socket is still alive before trusting it. Verified against the live
 * access server — see scripts/mt5-read-verify.ts.
 */
const HEALTH_COMMAND = "TIME_SERVER";

function parseEndpoint(baseUrl: string): { host: string; port: number } {
  const withScheme = /^[a-z0-9+.-]+:\/\//i.test(baseUrl) ? baseUrl : `tcp://${baseUrl}`;
  const u = new URL(withScheme);
  if (!u.hostname) throw new Error(`could not parse a host out of MT5_BASE_URL=${baseUrl}`);
  return { host: u.hostname, port: u.port ? Number(u.port) : 443 };
}

function describe(e: unknown): string {
  if (e instanceof Error) {
    const code = (e as NodeJS.ErrnoException).code;
    return `${e.name}: ${e.message}${code ? ` [${code}]` : ""}`;
  }
  return String(e);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class MT5Connection {
  private readonly host: string;
  private readonly port: number;
  /**
   * Deferred config failure (missing/unparseable MT5_BASE_URL). Held rather
   * than thrown so that constructing the provider — which happens at import
   * time in server.ts — can never take the whole process down. It surfaces on
   * /health and on the first request instead.
   */
  private readonly configError: Error | null = null;
  private lastError: string | null = null;
  private lastConnectedAt: string | null = null;
  private readonly opts: Required<Omit<MT5ConnectionOptions, "onEvent" | "baseUrl" | "login" | "password">>;
  private readonly onEvent: (event: string, detail: string) => void;

  private socket: net.Socket | tls.TLSSocket | null = null;
  private stream = new ByteStream();
  private packetNum = 0;
  private crypt: MT5Crypt | null = null;
  private sentFirstPacket = false;

  /** Serializes requests: each one chains onto the previous one's completion. */
  private tail: Promise<unknown> = Promise.resolve();
  /** In-flight dial, so concurrent callers share one reconnect instead of racing. */
  private dialing: Promise<void> | null = null;
  private ready = false;
  private closed = false;
  private lastActivityMs = 0;
  private healthTimer: NodeJS.Timeout | null = null;
  private transport: Transport | null = null;

  constructor(private readonly cfg: MT5ConnectionOptions) {
    let host = "";
    let port = 0;
    try {
      ({ host, port } = parseEndpoint(cfg.baseUrl));
      if (!cfg.login || !cfg.password) {
        throw new Error("MT5_MANAGER_LOGIN and MT5_MANAGER_PASSWORD must both be set");
      }
    } catch (e) {
      this.configError = e instanceof Error ? e : new Error(String(e));
    }
    this.host = host;
    this.port = port;
    this.opts = {
      tlsMode: cfg.tlsMode ?? "auto",
      tlsInsecure: cfg.tlsInsecure ?? false,
      webapiVersion: cfg.webapiVersion ?? "3211",
      webapiAgent: cfg.webapiAgent ?? "MileleMCP",
      cryptMethod: (cfg.cryptMethod ?? "NONE").toUpperCase(),
      timeoutMs: cfg.timeoutMs ?? 15000,
      maxReconnectAttempts: cfg.maxReconnectAttempts ?? 5,
      healthCheckIntervalMs: cfg.healthCheckIntervalMs ?? 30000,
    };
    this.onEvent = cfg.onEvent ?? (() => {});
  }

  get endpoint(): string { return this.configError ? "(unconfigured)" : `${this.host}:${this.port}`; }
  get activeTransport(): Transport | null { return this.transport; }
  get isReady(): boolean { return this.ready; }

  /**
   * A snapshot for /health. Never dials — it reports what the last real attempt
   * observed, so a health check stays cheap and cannot hang on a dead broker.
   */
  health(): ProviderHealth {
    // Order matters. A socket the server dropped while idle leaves no lastError,
    // so "have we ever connected?" has to be what separates disconnected from
    // never_connected — otherwise a healthy-but-idle link reads as never up.
    const state: ProviderHealth["state"] =
      this.configError ? "error" :
      this.ready ? "connected" :
      this.lastConnectedAt ? "disconnected" :
      this.lastError ? "error" :
      "never_connected";

    return {
      configured: this.configError === null,
      endpoint: this.endpoint,
      state,
      ...(this.transport ? { transport: this.transport } : {}),
      ...(this.lastConnectedAt ? { lastConnectedAt: this.lastConnectedAt } : {}),
      ...(this.configError ? { lastError: this.configError.message } : this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  // ------------------------------------------------------------ public surface

  /**
   * Run one command on the shared socket. Queued behind any in-flight request,
   * so this is safe to call concurrently from independent tool invocations.
   */
  async request(cmd: string, params?: Record<string, string | number>): Promise<MT5Response> {
    if (this.closed) throw new MT5TransportError("connection has been closed");
    const run = this.tail.then(
      () => this.runSerialized(cmd, params),
      () => this.runSerialized(cmd, params), // a previous failure must not poison the queue
    );
    // The queue advances on settle regardless of outcome; the caller sees the real result.
    this.tail = run.catch(() => {});
    return run;
  }

  /** Establishes the session eagerly. Optional — request() connects on demand. */
  async connect(): Promise<void> {
    await this.ensureConnected();
  }

  close(): void {
    this.closed = true;
    this.stopHealthCheck();
    this.teardownSocket();
  }

  // --------------------------------------------------------------- the request

  private async runSerialized(cmd: string, params?: Record<string, string | number>): Promise<MT5Response> {
    await this.ensureConnected();

    try {
      return await this.exchange(cmd, params);
    } catch (e) {
      // A valid non-zero RETCODE is an answer, not a broken pipe — surface it.
      if (e instanceof MT5CommandError) throw e;

      // Transport-level failure: the session is gone. Re-dial and retry ONCE.
      // Safe because every command reaching this module is a read.
      this.onEvent("reconnect", `${cmd} failed on a dead socket (${describe(e)}); re-dialing`);
      this.markDead();
      await this.ensureConnected();
      return this.exchange(cmd, params);
    }
  }

  private async exchange(cmd: string, params?: Record<string, string | number>): Promise<MT5Response> {
    this.send(cmd, params);
    const body = await this.receive();
    const res = parseResponse(body);
    this.lastActivityMs = Date.now();

    if (res.cmd !== cmd) {
      // Framing desync — the stream can no longer be trusted for future requests.
      this.markDead();
      throw new MT5TransportError(`response command mismatch: sent ${cmd}, got ${JSON.stringify(res.cmd)} (raw: ${res.rawFields})`);
    }
    if (res.retcode !== null && res.retcode !== 0) {
      throw new MT5CommandError(cmd, res.retcode, res.retcodeText, res.rawFields);
    }
    return res;
  }

  // ------------------------------------------------------------- connect + auth

  private async ensureConnected(): Promise<void> {
    if (this.configError) throw new MT5TransportError(`MT5 connection is not configured: ${this.configError.message}`);
    if (this.closed) throw new MT5TransportError("connection has been closed");
    if (this.ready) return;
    if (this.dialing) return this.dialing;

    this.dialing = this.dialWithBackoff().finally(() => { this.dialing = null; });
    return this.dialing;
  }

  private async dialWithBackoff(): Promise<void> {
    const attempts = this.opts.maxReconnectAttempts;
    let lastError: unknown = null;

    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        await this.dialOnce();
        this.ready = true;
        this.lastError = null;
        this.lastConnectedAt = new Date().toISOString();
        this.lastActivityMs = Date.now();
        this.startHealthCheck();
        this.onEvent("connected", `authenticated as ${this.cfg.login} over ${this.transport} to ${this.endpoint}`);
        return;
      } catch (e) {
        lastError = e;
        this.teardownSocket();
        if (attempt < attempts) {
          const backoffMs = Math.min(250 * 2 ** (attempt - 1), 8000);
          this.onEvent("retry", `attempt ${attempt}/${attempts} failed (${describe(e)}); retrying in ${backoffMs}ms`);
          await sleep(backoffMs);
        }
      }
    }

    // A refused, timed-out or blackholed socket from a cloud host is almost
    // always egress or an IP allowlist on the broker side, not a bug. Say so in
    // the error, since this is what an operator reads off /health.
    //
    // An allowlist that DROPS packets (the common case) never produces
    // ECONNREFUSED — it looks like a silent timeout — so the message is matched
    // too, not just the errno.
    const code = (lastError as NodeJS.ErrnoException | null)?.code ?? "";
    const text = lastError instanceof Error ? lastError.message : String(lastError ?? "");
    const looksLikeReachability =
      ["ECONNREFUSED", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND", "ECONNRESET"].includes(code) ||
      /timeout|timed out/i.test(text);
    const hint = looksLikeReachability
      ? ` — the MT5 access server refused, dropped or ignored the TCP connection. Check outbound ` +
        `egress from this host, and if the access server enforces an IP allowlist, this host's ` +
        `egress IP must be whitelisted.`
      : "";
    const message = `could not establish an authenticated MT5 session to ${this.endpoint} ` +
      `after ${attempts} attempts: ${describe(lastError)}${hint}`;
    this.lastError = message;
    throw new MT5TransportError(message, lastError);
  }

  /** One full dial: transport, then the challenge-response handshake. */
  private async dialOnce(): Promise<void> {
    const transports: Transport[] =
      this.opts.tlsMode === "true" ? ["tls"] :
      this.opts.tlsMode === "false" ? ["plain-tcp"] :
      ["plain-tcp", "tls"];

    let lastError: unknown = null;
    for (const transport of transports) {
      try {
        await this.openSocket(transport);
        // Emitted separately so a caller can tell a transport failure from an
        // auth failure — that distinction is the whole point of the probe.
        this.onEvent("transport", `socket connected over ${transport}`);
        const startRes = await this.authStart();
        this.onEvent("challenge", `SRV_RAND=${startRes.params.SRV_RAND}`);
        const answer = await this.authAnswer(startRes);
        this.onEvent("authenticated",
          `RETCODE=${answer.retcodeText} VERSION_ACCESS=${answer.params.VERSION_ACCESS ?? "?"} ` +
          `VERSION_TRADE=${answer.params.VERSION_TRADE ?? "?"}`);
        this.transport = transport;
        return;
      } catch (e) {
        lastError = e;
        this.teardownSocket();
      }
    }
    throw lastError instanceof Error ? lastError : new MT5TransportError(String(lastError));
  }

  private async openSocket(transport: Transport): Promise<void> {
    this.stream = new ByteStream();
    this.packetNum = 0;
    this.crypt = null;
    this.sentFirstPacket = false;

    let connected = false;
    let rejectConnect: (e: Error) => void = () => {};

    const s: net.Socket | tls.TLSSocket = transport === "tls"
      ? tls.connect({ host: this.host, port: this.port, rejectUnauthorized: !this.opts.tlsInsecure, servername: this.host })
      : net.connect({ host: this.host, port: this.port });

    // One permanent error handler: it rejects the connect promise before the
    // handshake completes and feeds the read stream afterwards. Never a window
    // where 'error' is unhandled.
    s.on("error", (e: Error) => {
      if (connected) { this.stream.fail(e); this.markDead(); }
      else rejectConnect(e);
    });
    s.on("data", (c: Buffer) => this.stream.push(c));
    s.on("close", () => { this.stream.end(); this.markDead(); });
    s.setTimeout(this.opts.timeoutMs, () => {
      s.destroy(new Error(`socket idle timeout after ${this.opts.timeoutMs}ms`));
    });

    await new Promise<void>((resolve, reject) => {
      rejectConnect = reject;
      s.once(transport === "tls" ? "secureConnect" : "connect", () => { connected = true; resolve(); });
    });

    this.socket = s;
  }

  private async authStart(): Promise<MT5Response> {
    const res = await this.exchange("AUTH_START", {
      VERSION: this.opts.webapiVersion,
      AGENT: this.opts.webapiAgent,
      LOGIN: this.cfg.login,
      TYPE: "MANAGER",
      CRYPT_METHOD: this.opts.cryptMethod,
    });
    if (!res.params.SRV_RAND) {
      throw new MT5TransportError(`AUTH_START returned no SRV_RAND (raw: ${res.rawFields})`);
    }
    return res;
  }

  private async authAnswer(startRes: MT5Response): Promise<MT5Response> {
    const cliRand = crypto.randomBytes(16).toString("hex");
    const res = await this.exchange("AUTH_ANSWER", {
      SRV_RAND_ANSWER: hashPasswordRand(this.cfg.password, startRes.params.SRV_RAND),
      CLI_RAND: cliRand,
    });

    // Mutual auth: the server must prove it knows the password too.
    const expected = hashPasswordRand(this.cfg.password, cliRand);
    const actual = res.params.CLI_RAND_ANSWER;
    if (!actual || actual.toLowerCase() !== expected.toLowerCase()) {
      throw new MT5TransportError(
        `server failed the mutual-auth check: CLI_RAND_ANSWER expected ${expected}, got ${actual ?? "(absent)"}`,
      );
    }

    if (this.opts.cryptMethod === "AES256OFB") {
      if (!res.params.CRYPT_RAND) throw new MT5TransportError("AES256OFB requested but server returned no CRYPT_RAND");
      this.crypt = new MT5Crypt(this.cfg.password, res.params.CRYPT_RAND);
    }
    return res;
  }

  // ------------------------------------------------------------------ the wire

  private nextPacketNum(): number {
    this.packetNum = this.packetNum >= MAX_CLIENT_COMMAND ? 1 : this.packetNum + 1;
    return this.packetNum;
  }

  private send(cmd: string, params?: Record<string, string | number>): void {
    const socket = this.socket;
    if (!socket) throw new MT5TransportError("no socket");

    const num = this.nextPacketNum();
    let body = formatBody(cmd, params);
    // The auth pair travels in the clear; the cipher only starts once negotiated.
    if (this.crypt) body = this.crypt.encrypt(body);

    const header = formatHeader(body.length, num, 0);
    const packet = this.sentFirstPacket
      ? Buffer.concat([header, body])
      : Buffer.concat([Buffer.from(FIRST_PACKET_PREFIX, "ascii"), header, body]);
    this.sentFirstPacket = true;

    socket.write(packet);
  }

  /** Reads one logical response: skips keepalives, joins extension packets. */
  private async receive(): Promise<Buffer> {
    let assembled = Buffer.alloc(0);

    for (;;) {
      let header = await this.stream.read(PACKET_HEADER_SIZE);

      // The server may echo the MT5WEBAPI prefix on the first response.
      if (header.toString("ascii") === FIRST_PACKET_PREFIX) {
        header = await this.stream.read(PACKET_HEADER_SIZE);
      }

      const headerText = header.toString("ascii");
      const bodyLen = Number.parseInt(headerText.slice(0, 4), 16);
      const num = Number.parseInt(headerText.slice(4, 8), 16);
      const flag = Number.parseInt(headerText.slice(8, 9), 10);

      if (Number.isNaN(bodyLen) || Number.isNaN(num)) {
        throw new MT5TransportError(
          `malformed packet header ${JSON.stringify(headerText)} (hex ${header.toString("hex")}) — ` +
          `this usually means the peer is not speaking the MT5 WebAPI protocol on this port`,
        );
      }

      if (bodyLen === 0) continue; // keepalive ping

      // crypt is only non-null once AUTH_ANSWER has negotiated it, so the
      // auth pair itself is correctly read in the clear.
      let body = await this.stream.read(bodyLen);
      if (this.crypt) body = this.crypt.decrypt(body);

      if (num !== this.packetNum) continue; // stray packet from an abandoned sequence

      assembled = Buffer.concat([assembled, body]);
      if (flag === 0) break; // no extension packets follow
    }

    return assembled;
  }

  // -------------------------------------------------------------- health + teardown

  private startHealthCheck(): void {
    if (this.healthTimer || this.opts.healthCheckIntervalMs <= 0) return;
    this.healthTimer = setInterval(() => {
      if (!this.ready || this.closed) return;
      if (Date.now() - this.lastActivityMs < this.opts.healthCheckIntervalMs) return;
      // Queued like any request, so it can never interleave with a real one.
      // A failure here just marks the socket dead; the next request re-dials.
      this.request(HEALTH_COMMAND).catch((e) => {
        this.onEvent("health", `health check failed: ${describe(e)}`);
      });
    }, this.opts.healthCheckIntervalMs);
    // Never hold the process open on the health timer alone.
    this.healthTimer.unref?.();
  }

  private stopHealthCheck(): void {
    if (this.healthTimer) { clearInterval(this.healthTimer); this.healthTimer = null; }
  }

  private markDead(): void {
    if (!this.ready) return;
    this.ready = false;
    this.onEvent("disconnected", "socket is no longer usable; next request will re-authenticate");
  }

  private teardownSocket(): void {
    this.ready = false;
    const s = this.socket;
    this.socket = null;
    if (!s) return;
    try { s.removeAllListeners(); s.destroy(); } catch { /* teardown, nothing to salvage */ }
  }
}
