import { describe, it, expect, beforeEach, afterEach } from "vitest";
import express from "express";
import type { Server } from "node:http";
import { AddressInfo } from "node:net";
import { MockIdentityProvider } from "../src/providers/mock/identity.js";
import { MockTradingProvider } from "../src/providers/mock/trading.js";
import { AuthGate } from "../src/auth/gate.js";
import { tokenStore } from "../src/auth/tokens.js";
import { RateLimiter } from "../src/middleware/ratelimit.js";
import { connectRouter } from "../src/routes/connect.js";
import {
  getAccountSummary, placeMarketOrder, type ToolDeps,
} from "../src/tools/index.js";

// Real tool deps — the same gate + trading the live server uses. A token minted
// via /connect/initiate must work against these exactly as a real one would.
const deps: ToolDeps = {
  gate: new AuthGate(new MockIdentityProvider()),
  trading: new MockTradingProvider(),
};

// Mock portal passwords (see src/providers/mock/identity.ts).
const PW_A = "portal-pw-A";
const PW_C = "portal-pw-C"; // client_C is suspended / non-KYC

// Spin up a *fresh* app per test so each gets its own rate-limiter window —
// initiate calls in one test never eat another test's brute-force budget.
let server: Server;
let baseUrl: string;

beforeEach(async () => {
  const app = express();
  app.use(express.json());
  app.use(
    "/connect",
    connectRouter({
      identity: new MockIdentityProvider(),
      gate: new AuthGate(new MockIdentityProvider()),
      mcpBaseUrl: "https://milele.example.com",
    }),
  );
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve())),
  );
});

function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  return fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

function get(path: string, headers: Record<string, string> = {}) {
  return fetch(`${baseUrl}${path}`, { method: "GET", headers });
}

describe("/connect/initiate — token issuance", () => {
  it("valid creds + scope:read_write → mints a working read_write token a write tool accepts", async () => {
    const res = await post("/connect/initiate", {
      clientId: "client_A", password: PW_A, scope: "read_write",
    });
    expect(res.status).toBe(201);
    const body = await res.json();

    // Response shape: the /mcp URL + the bearer token, and nothing leaking the login.
    expect(body.mcpUrl).toBe("https://milele.example.com/mcp");
    expect(body.token).toMatch(/^mp_/);
    expect(body.tokenType).toBe("Bearer");
    expect(body.authorizationHeader).toBe(`Bearer ${body.token}`);
    expect(body.scope).toBe("read_write");
    expect(JSON.stringify(body)).not.toContain("50001"); // login never disclosed

    // The minted token actually works as a read_write token against a WRITE tool.
    const w = await placeMarketOrder(deps, body.token, {
      symbol: "XAUUSD", side: "buy", volume: 0.2, confirm: true, idempotencyKey: "connect-rw-1",
    });
    expect(w.ok).toBe(true);
    if (w.ok) expect(w.data.status).toBe("filled");
  });

  it("scope:read (and default scope) → token is rejected by write tools (forbidden_scope)", async () => {
    // Explicit read.
    const explicit = await (await post("/connect/initiate", {
      clientId: "client_A", password: PW_A, scope: "read",
    })).json();
    expect(explicit.scope).toBe("read");

    // Default scope when omitted is the safer "read".
    const defaulted = await (await post("/connect/initiate", {
      clientId: "client_A", password: PW_A,
    })).json();
    expect(defaulted.scope).toBe("read");

    for (const token of [explicit.token, defaulted.token]) {
      // A read token still passes read tools…
      const r = await getAccountSummary(deps, token);
      expect(r.ok).toBe(true);
      // …but is denied by every write tool.
      const w = await placeMarketOrder(deps, token, {
        symbol: "XAUUSD", side: "buy", volume: 0.1, confirm: true, idempotencyKey: `connect-ro-${token.slice(-4)}`,
      });
      expect(w.ok).toBe(false);
      if (!w.ok) expect(w.error).toBe("forbidden_scope");
    }
  });

  it("bad credentials → no token, denied + audited", async () => {
    const res = await post("/connect/initiate", {
      clientId: "client_A", password: "wrong-password", scope: "read_write",
    });
    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.error).toBe("invalid_credentials");
    expect(body.token).toBeUndefined();
  });

  it("suspended / non-KYC account → no token (account_not_live)", async () => {
    // client_C authenticates fine but owns a suspended, non-approved login.
    const res = await post("/connect/initiate", {
      clientId: "client_C", password: PW_C, scope: "read",
    });
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toBe("account_not_live");
    expect(body.token).toBeUndefined();
  });

  it("login is resolved from ownership, NEVER from the request body", async () => {
    // Caller authenticates as client_A but tries to bind the token to B's login
    // (50002) via the body. The body login must be ignored; the token must be
    // bound to A's owned login (50001).
    const body = await (await post("/connect/initiate", {
      clientId: "client_A", password: PW_A, scope: "read", login: 50002, mt5Login: 50002,
    })).json();

    const rec = await tokenStore.validate(body.token);
    expect(rec).not.toBeNull();
    expect(rec!.clientId).toBe("client_A");
    expect(rec!.login).toBe(50001); // ownership wins, body is ignored

    // And it can only read A's account.
    const r = await getAccountSummary(deps, body.token);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.data?.login).toBe(50001);
  });
});

describe("/connect/revoke", () => {
  it("revokes a token so it is then rejected everywhere", async () => {
    const minted = await (await post("/connect/initiate", {
      clientId: "client_A", password: PW_A, scope: "read_write",
    })).json();

    // Works before revocation.
    expect((await getAccountSummary(deps, minted.token)).ok).toBe(true);

    const res = await post("/connect/revoke", { token: minted.token });
    expect(res.status).toBe(200);
    expect((await res.json()).revoked).toBe(true);

    // Rejected by a read tool…
    const r = await getAccountSummary(deps, minted.token);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe("invalid_token");

    // …and by a write tool.
    const w = await placeMarketOrder(deps, minted.token, {
      symbol: "XAUUSD", side: "buy", volume: 0.1, confirm: true, idempotencyKey: "revoked-key-1",
    });
    expect(w.ok).toBe(false);
    if (!w.ok) expect(w.error).toBe("invalid_token");

    // …and /connect/activity no longer trusts it.
    const act = await get("/connect/activity", { authorization: `Bearer ${minted.token}` });
    expect(act.status).toBe(401);
  });
});

describe("/connect/activity", () => {
  it("returns ONLY the caller's own audit entries, never another client's", async () => {
    const a = await (await post("/connect/initiate", {
      clientId: "client_A", password: PW_A, scope: "read",
    })).json();
    const b = await (await post("/connect/initiate", {
      clientId: "client_B", password: "portal-pw-B", scope: "read",
    })).json();

    // Generate distinct activity for each client.
    await getAccountSummary(deps, a.token);
    await getAccountSummary(deps, b.token);

    const actA = await (await get("/connect/activity", { authorization: `Bearer ${a.token}` })).json();
    const actB = await (await get("/connect/activity", { authorization: `Bearer ${b.token}` })).json();

    expect(Array.isArray(actA.activity)).toBe(true);
    expect(actA.activity.length).toBeGreaterThan(0);

    // A sees get_account_summary it ran; it never sees B's, and the raw login is
    // not exposed in the client-facing shape.
    const aActions = actA.activity.map((e: any) => e.action);
    expect(aActions).toContain("get_account_summary");
    expect(JSON.stringify(actA)).not.toContain("50001");
    expect(JSON.stringify(actA)).not.toContain("50002");

    // Cross-client isolation: B's trail and A's trail are disjoint identities.
    expect(JSON.stringify(actA)).not.toContain("client_B");
    expect(JSON.stringify(actB)).not.toContain("client_A");
  });

  it("rejects an unauthenticated / garbage token", async () => {
    expect((await get("/connect/activity")).status).toBe(401);
    expect((await get("/connect/activity", { authorization: "Bearer mp_garbage" })).status).toBe(401);
  });
});

describe("/connect/initiate — brute-force rate limiting", () => {
  it("throttles repeated initiate attempts from one IP (429 after the budget)", async () => {
    // The router allows 5 initiate attempts/min/IP. The 6th is rate-limited
    // regardless of whether the credentials are right.
    const statuses: number[] = [];
    for (let i = 0; i < 7; i++) {
      const res = await post("/connect/initiate", { clientId: "client_A", password: "wrong" });
      statuses.push(res.status);
    }
    expect(statuses.slice(0, 5).every((s) => s === 401)).toBe(true);
    expect(statuses.slice(5).every((s) => s === 429)).toBe(true);
  });
});

describe("RateLimiter (unit)", () => {
  it("allows up to max within a window, then blocks until the window slides", () => {
    const rl = new RateLimiter(3, 1000);
    expect(rl.check("ip", 0)).toBe(true);
    expect(rl.check("ip", 100)).toBe(true);
    expect(rl.check("ip", 200)).toBe(true);
    expect(rl.check("ip", 300)).toBe(false); // budget spent
    expect(rl.check("ip", 1101)).toBe(true);  // first hit (t=0) aged out
    // A different key has its own independent budget.
    expect(rl.check("other", 300)).toBe(true);
  });
});
