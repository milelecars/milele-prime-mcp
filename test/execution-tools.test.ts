import { describe, it, expect } from "vitest";
import { MockIdentityProvider } from "../src/providers/mock/identity.js";
import { MockTradingProvider } from "../src/providers/mock/trading.js";
import { AuthGate } from "../src/auth/gate.js";
import { tokenStore } from "../src/auth/tokens.js";
import { auditTail } from "../src/middleware/audit.js";
import {
  placeMarketOrder, placePendingOrder, modifyPosition, closePosition, cancelOrder,
  getOpenPositions, getPendingOrders, type ToolDeps,
} from "../src/tools/index.js";

// Each test file gets its own module registry under vitest, so the mock's
// in-memory book here is independent of the other suites.
const deps: ToolDeps = {
  gate: new AuthGate(new MockIdentityProvider()),
  trading: new MockTradingProvider(),
};

// client_A owns 50001, client_B owns 50002 — both live. We mint fresh tokens of
// the needed scope per test.
const rw = (client: string, login: number) => tokenStore.issue(client, login, "read_write");
const ro = (client: string, login: number) => tokenStore.issue(client, login, "read");

let keySeq = 0;
const idem = () => `exec-tool-key-${keySeq++}`;

async function lastAuditFor(tool: string) {
  const entries = await auditTail(5000);
  return [...entries].reverse().find((e) => e.tool === tool);
}

describe("write tools — succeed with read_write, rejected with read-only", () => {
  it("place_market_order succeeds with a read_write token", async () => {
    const t = await rw("client_A", 50001);
    const r = await placeMarketOrder(deps, t.token, {
      symbol: "XAUUSD", side: "buy", volume: 0.3, confirm: true, idempotencyKey: idem(),
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.data.status).toBe("filled");
      expect(typeof r.data.ticket).toBe("number");
    }
  });

  it("place_pending_order succeeds with a read_write token", async () => {
    const t = await rw("client_A", 50001);
    const r = await placePendingOrder(deps, t.token, {
      symbol: "EURUSD", type: "buy_limit", volume: 0.2, price: 1.05, confirm: true, idempotencyKey: idem(),
    });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.data.status).toBe("placed");
  });

  it("modify_position succeeds with a read_write token", async () => {
    const t = await rw("client_A", 50001);
    const opened = await placeMarketOrder(deps, t.token, {
      symbol: "XAUUSD", side: "buy", volume: 0.1, confirm: true, idempotencyKey: idem(),
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const r = await modifyPosition(deps, t.token, {
      ticket: opened.data.ticket, stopLoss: 2300, takeProfit: 2400, confirm: true,
    });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.data.status).toBe("modified");
  });

  it("close_position succeeds with a read_write token", async () => {
    const t = await rw("client_A", 50001);
    const opened = await placeMarketOrder(deps, t.token, {
      symbol: "XAUUSD", side: "buy", volume: 0.1, confirm: true, idempotencyKey: idem(),
    });
    if (!opened.ok) throw new Error("setup failed");
    const r = await closePosition(deps, t.token, { ticket: opened.data.ticket, confirm: true });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.data.status).toBe("closed");
  });

  it("cancel_order succeeds with a read_write token", async () => {
    const t = await rw("client_A", 50001);
    const placed = await placePendingOrder(deps, t.token, {
      symbol: "US30", type: "buy_stop", volume: 1, price: 39000, confirm: true, idempotencyKey: idem(),
    });
    if (!placed.ok) throw new Error("setup failed");
    const r = await cancelOrder(deps, t.token, { ticket: placed.data.ticket, confirm: true });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.data.cancelled).toBe(1);
  });

  // Every write tool must reject a read-only token with forbidden_scope.
  const readOnlyCases: Array<[string, (token: string) => Promise<{ ok: boolean; error?: string }>]> = [
    ["place_market_order", (tok) => placeMarketOrder(deps, tok, { symbol: "XAUUSD", side: "buy", volume: 0.1, confirm: true, idempotencyKey: idem() })],
    ["place_pending_order", (tok) => placePendingOrder(deps, tok, { symbol: "XAUUSD", type: "buy_limit", volume: 0.1, price: 2300, confirm: true, idempotencyKey: idem() })],
    ["modify_position", (tok) => modifyPosition(deps, tok, { ticket: 1, stopLoss: 2300, confirm: true })],
    ["close_position", (tok) => closePosition(deps, tok, { ticket: 1, confirm: true })],
    ["cancel_order", (tok) => cancelOrder(deps, tok, { ticket: 11, confirm: true })],
  ];

  for (const [name, call] of readOnlyCases) {
    it(`${name} is rejected (forbidden_scope) with a read-only token`, async () => {
      const t = await ro("client_A", 50001);
      const r = await call(t.token);
      expect(r.ok).toBe(false);
      expect(r.error).toBe("forbidden_scope");
    });
  }
});

describe("write tools — cross-account isolation", () => {
  it("B cannot modify, close, or cancel anything on A's account", async () => {
    const ta = await rw("client_A", 50001);
    const tb = await rw("client_B", 50002);

    // A opens a position and places a pending order on its OWN account.
    const aPos = await placeMarketOrder(deps, ta.token, {
      symbol: "XAUUSD", side: "buy", volume: 0.4, confirm: true, idempotencyKey: idem(),
    });
    const aOrd = await placePendingOrder(deps, ta.token, {
      symbol: "US30", type: "buy_limit", volume: 1, price: 38000, confirm: true, idempotencyKey: idem(),
    });
    if (!aPos.ok || !aOrd.ok) throw new Error("setup failed");

    // B aims its write tools at A's tickets — each must be rejected as not-found
    // (the ticket is not in B's book), and A's book must be untouched.
    const mod = await modifyPosition(deps, tb.token, { ticket: aPos.data.ticket, stopLoss: 1, confirm: true });
    const close = await closePosition(deps, tb.token, { ticket: aPos.data.ticket, confirm: true });
    const cancel = await cancelOrder(deps, tb.token, { ticket: aOrd.data.ticket, confirm: true });

    expect(mod.ok).toBe(false);
    if (!mod.ok) expect(mod.error).toBe("position_not_found");
    expect(close.ok).toBe(false);
    if (!close.ok) expect(close.error).toBe("position_not_found");
    expect(cancel.ok).toBe(false);
    if (!cancel.ok) expect(cancel.error).toBe("order_not_found");

    // A's position and order survived B's attempts, unchanged.
    const aPositions = await getOpenPositions(deps, ta.token);
    const aOrders = await getPendingOrders(deps, ta.token);
    if (aPositions.ok) expect(aPositions.data.some((p) => p.ticket === aPos.data.ticket)).toBe(true);
    if (aOrders.ok) expect(aOrders.data.some((o) => o.ticket === aOrd.data.ticket)).toBe(true);
  });
});

describe("close_position — partial vs full", () => {
  it("partial close reduces the position volume; full close removes it", async () => {
    const t = await rw("client_A", 50001);
    const opened = await placeMarketOrder(deps, t.token, {
      symbol: "XAUUSD", side: "buy", volume: 1.0, confirm: true, idempotencyKey: idem(),
    });
    if (!opened.ok) throw new Error("setup failed");
    const ticket = opened.data.ticket;

    // Partial close 0.4 of 1.0 → 0.6 remaining.
    const partial = await closePosition(deps, t.token, { ticket, volume: 0.4, confirm: true });
    expect(partial.ok).toBe(true);
    if (partial.ok) {
      expect(partial.data.volume).toBe(0.4);
      expect(partial.data.remainingVolume).toBe(0.6);
    }
    const afterPartial = await getOpenPositions(deps, t.token);
    if (afterPartial.ok) {
      expect(afterPartial.data.find((p) => p.ticket === ticket)?.volume).toBe(0.6);
    }

    // Full close (no volume) removes the position entirely.
    const full = await closePosition(deps, t.token, { ticket, confirm: true });
    expect(full.ok).toBe(true);
    if (full.ok) expect(full.data.remainingVolume).toBe(0);
    const afterFull = await getOpenPositions(deps, t.token);
    if (afterFull.ok) expect(afterFull.data.some((p) => p.ticket === ticket)).toBe(false);
  });

  it("rejects a partial-close volume larger than the position", async () => {
    const t = await rw("client_A", 50001);
    const opened = await placeMarketOrder(deps, t.token, {
      symbol: "XAUUSD", side: "buy", volume: 0.5, confirm: true, idempotencyKey: idem(),
    });
    if (!opened.ok) throw new Error("setup failed");
    const r = await closePosition(deps, t.token, { ticket: opened.data.ticket, volume: 5, confirm: true });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe("invalid_close_volume");
  });
});

describe("cancel_order — bulk by symbol", () => {
  it("bulk cancel removes only the given symbol's pending orders for that account", async () => {
    const t = await rw("client_A", 50001);
    // Two US30 pending orders and one EURUSD pending order for A.
    await placePendingOrder(deps, t.token, { symbol: "US30", type: "buy_limit", volume: 1, price: 38000, confirm: true, idempotencyKey: idem() });
    await placePendingOrder(deps, t.token, { symbol: "US30", type: "sell_limit", volume: 1, price: 39000, confirm: true, idempotencyKey: idem() });
    await placePendingOrder(deps, t.token, { symbol: "EURUSD", type: "buy_limit", volume: 0.2, price: 1.05, confirm: true, idempotencyKey: idem() });

    const before = await getPendingOrders(deps, t.token);
    const us30Before = before.ok ? before.data.filter((o) => o.symbol === "US30").length : 0;
    expect(us30Before).toBeGreaterThanOrEqual(2);

    const r = await cancelOrder(deps, t.token, { symbol: "US30", confirm: true });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.data.cancelled).toBe(us30Before);
      expect(r.data.orders.every((o) => o.status === "cancelled")).toBe(true);
    }

    const after = await getPendingOrders(deps, t.token);
    if (after.ok) {
      // No US30 left, but the EURUSD order survives.
      expect(after.data.some((o) => o.symbol === "US30")).toBe(false);
      expect(after.data.some((o) => o.symbol === "EURUSD")).toBe(true);
    }
  });
});

describe("write tools — idempotency & audit", () => {
  it("the same place_market_order key submitted twice creates ONE order", async () => {
    const t = await rw("client_A", 50001);
    const key = "shared-market-key-xyz";

    const before = await getOpenPositions(deps, t.token);
    const countBefore = before.ok ? before.data.length : 0;

    const first = await placeMarketOrder(deps, t.token, {
      symbol: "XAUUSD", side: "buy", volume: 0.7, confirm: true, idempotencyKey: key,
    });
    const second = await placeMarketOrder(deps, t.token, {
      symbol: "XAUUSD", side: "buy", volume: 0.7, confirm: true, idempotencyKey: key,
    });

    expect(first.ok && second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.data.ticket).toBe(first.data.ticket); // replay returns the original
    }
    const after = await getOpenPositions(deps, t.token);
    const countAfter = after.ok ? after.data.length : 0;
    expect(countAfter).toBe(countBefore + 1); // exactly one new position, not two
  });

  it("a successful write is audited as ok with the resolved identity", async () => {
    const t = await rw("client_A", 50001);
    await placeMarketOrder(deps, t.token, {
      symbol: "XAUUSD", side: "buy", volume: 0.1, confirm: true, idempotencyKey: idem(),
    });
    const entry = await lastAuditFor("place_market_order");
    expect(entry?.status).toBe("ok");
    expect(entry?.clientId).toBe("client_A");
    expect(entry?.login).toBe(50001);
  });

  it("a forbidden_scope write is audited as denied", async () => {
    const t = await ro("client_A", 50001);
    await placeMarketOrder(deps, t.token, {
      symbol: "XAUUSD", side: "buy", volume: 0.1, confirm: true, idempotencyKey: idem(),
    });
    const entry = await lastAuditFor("place_market_order");
    expect(entry?.status).toBe("denied");
    expect(entry?.detail).toBe("forbidden_scope");
  });
});
