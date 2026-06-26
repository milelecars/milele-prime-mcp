import { describe, it, expect } from "vitest";
import { z } from "zod";
import { MockIdentityProvider } from "../src/providers/mock/identity.js";
import { MockTradingProvider } from "../src/providers/mock/trading.js";
import { AuthGate } from "../src/auth/gate.js";
import { tokenStore } from "../src/auth/tokens.js";
import { runTool, type ToolDeps } from "../src/tools/index.js";
import { auditTail } from "../src/middleware/audit.js";

// A trading provider that counts how many times the order actually reaches the
// broker — this is what lets us prove idempotency books ONE order, not two.
class CountingTradingProvider extends MockTradingProvider {
  placeMarketOrderCalls = 0;
  async placeMarketOrder(login: number, symbol: string, side: "buy" | "sell", volume: number) {
    this.placeMarketOrderCalls++;
    return super.placeMarketOrder(login, symbol, side, volume);
  }
}

const trading = new CountingTradingProvider();
const deps: ToolDeps = {
  gate: new AuthGate(new MockIdentityProvider()),
  trading,
};

// A THROWAWAY sample write tool. It exists only to exercise the execution gate
// (scope + confirmation + idempotency) — it is NOT registered with the MCP
// transport. The real write tools land in the next step. It mirrors exactly how
// a real write tool will call runTool: requireScope "read_write", a confirm
// flag, and an idempotency key, all from the caller's args.
const sampleInput = z.object({
  symbol: z.string().min(1),
  side: z.enum(["buy", "sell"]),
  volume: z.number().positive(),
  confirm: z.boolean().optional(),
  idempotencyKey: z.string().optional(),
});

function sampleExecuteMarketOrder(d: ToolDeps, token: string, args: unknown) {
  const parsed = sampleInput.parse(args);
  return runTool(
    d, token, "sample_execute_market_order", parsed,
    (login) => d.trading.placeMarketOrder(login, parsed.symbol, parsed.side, parsed.volume),
    { requireScope: "read_write", confirm: parsed.confirm, idempotencyKey: parsed.idempotencyKey },
  );
}

// Most-recent audit entry for a given tool name (in-memory buffer in tests).
async function lastAuditFor(tool: string) {
  const entries = await auditTail(1000);
  return [...entries].reverse().find((e) => e.tool === tool);
}

describe("execution foundation — scope enforcement", () => {
  it("rejects a READ-ONLY token on a write path with forbidden_scope", async () => {
    const t = await tokenStore.issue("client_A", 50001, "read"); // read scope
    const r = await sampleExecuteMarketOrder(deps, t.token, {
      symbol: "XAUUSD", side: "buy", volume: 0.1, confirm: true, idempotencyKey: "scope-test-1",
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe("forbidden_scope");
  });

  it("audits the read-only rejection as denied", async () => {
    const t = await tokenStore.issue("client_A", 50001, "read");
    await sampleExecuteMarketOrder(deps, t.token, {
      symbol: "XAUUSD", side: "buy", volume: 0.1, confirm: true, idempotencyKey: "scope-test-2",
    });
    const entry = await lastAuditFor("sample_execute_market_order");
    expect(entry?.status).toBe("denied");
    expect(entry?.detail).toBe("forbidden_scope");
  });

  it("ALLOWS a read_write token on the same write path", async () => {
    const t = await tokenStore.issue("client_A", 50001, "read_write");
    const r = await sampleExecuteMarketOrder(deps, t.token, {
      symbol: "XAUUSD", side: "buy", volume: 0.1, confirm: true, idempotencyKey: "allow-test-1",
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.data.status).toBe("filled");
      expect(typeof r.data.ticket).toBe("number");
    }
  });
});

describe("execution foundation — confirmation gate", () => {
  it("rejects a write that is not explicitly confirmed, without executing", async () => {
    const t = await tokenStore.issue("client_A", 50001, "read_write");
    const before = trading.placeMarketOrderCalls;
    const r = await sampleExecuteMarketOrder(deps, t.token, {
      symbol: "XAUUSD", side: "buy", volume: 0.1, idempotencyKey: "confirm-test-1", // no confirm
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe("confirmation_required");
    // Nothing was sent to the broker.
    expect(trading.placeMarketOrderCalls).toBe(before);
    const entry = await lastAuditFor("sample_execute_market_order");
    expect(entry?.status).toBe("denied");
    expect(entry?.detail).toBe("confirmation_required");
  });
});

describe("execution foundation — idempotency", () => {
  it("the same idempotency key submitted twice books ONE order, not two", async () => {
    const t = await tokenStore.issue("client_A", 50001, "read_write");
    const key = "idem-key-shared-123";
    const before = trading.placeMarketOrderCalls;

    const first = await sampleExecuteMarketOrder(deps, t.token, {
      symbol: "XAUUSD", side: "buy", volume: 0.2, confirm: true, idempotencyKey: key,
    });
    const second = await sampleExecuteMarketOrder(deps, t.token, {
      symbol: "XAUUSD", side: "buy", volume: 0.2, confirm: true, idempotencyKey: key,
    });

    expect(first.ok && second.ok).toBe(true);
    // The broker was hit exactly once across the two submissions.
    expect(trading.placeMarketOrderCalls).toBe(before + 1);
    // The retry returns the ORIGINAL result (same ticket), not a new order.
    if (first.ok && second.ok) {
      expect(second.data.ticket).toBe(first.data.ticket);
    }
  });

  it("different idempotency keys book distinct orders", async () => {
    const t = await tokenStore.issue("client_A", 50001, "read_write");
    const before = trading.placeMarketOrderCalls;
    const a = await sampleExecuteMarketOrder(deps, t.token, {
      symbol: "XAUUSD", side: "buy", volume: 0.1, confirm: true, idempotencyKey: "distinct-a",
    });
    const b = await sampleExecuteMarketOrder(deps, t.token, {
      symbol: "XAUUSD", side: "buy", volume: 0.1, confirm: true, idempotencyKey: "distinct-b",
    });
    expect(trading.placeMarketOrderCalls).toBe(before + 2);
    if (a.ok && b.ok) expect(a.data.ticket).not.toBe(b.data.ticket);
  });
});

describe("execution foundation — auditing", () => {
  it("audits a successful write attempt as ok", async () => {
    const t = await tokenStore.issue("client_A", 50001, "read_write");
    await sampleExecuteMarketOrder(deps, t.token, {
      symbol: "XAUUSD", side: "buy", volume: 0.1, confirm: true, idempotencyKey: "audit-ok-1",
    });
    const entry = await lastAuditFor("sample_execute_market_order");
    expect(entry?.status).toBe("ok");
    expect(entry?.clientId).toBe("client_A");
    expect(entry?.login).toBe(50001);
  });

  it("every write attempt — allowed or denied — produces an audit record", async () => {
    const before = (await auditTail(5000)).filter((e) => e.tool === "audit-count-tool").length;
    // One denied (read scope) and one ok (read_write), both must be audited.
    const ro = await tokenStore.issue("client_A", 50001, "read");
    const rw = await tokenStore.issue("client_A", 50001, "read_write");
    await runTool(deps, ro.token, "audit-count-tool", {}, (l) => deps.trading.placeMarketOrder(l, "XAUUSD", "buy", 0.1),
      { requireScope: "read_write", confirm: true, idempotencyKey: "audit-count-denied" });
    await runTool(deps, rw.token, "audit-count-tool", {}, (l) => deps.trading.placeMarketOrder(l, "XAUUSD", "buy", 0.1),
      { requireScope: "read_write", confirm: true, idempotencyKey: "audit-count-ok" });
    const after = (await auditTail(5000)).filter((e) => e.tool === "audit-count-tool");
    expect(after.length).toBe(before + 2);
    expect(after.map((e) => e.status).sort()).toEqual(["denied", "ok"]);
  });
});
