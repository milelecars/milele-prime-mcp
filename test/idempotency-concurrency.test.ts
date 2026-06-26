import { describe, it, expect } from "vitest";
import { MockIdentityProvider } from "../src/providers/mock/identity.js";
import { MockTradingProvider } from "../src/providers/mock/trading.js";
import { AuthGate } from "../src/auth/gate.js";
import { tokenStore } from "../src/auth/tokens.js";
import { placeMarketOrder, type ToolDeps } from "../src/tools/index.js";
import type { OrderSide, OrderOpenOptions } from "../src/providers/interfaces/trading.js";

// A provider whose placeMarketOrder is BOTH counted and slow. The delay forces
// the second concurrent submission to lose the claim while the first is still
// executing, so it must exercise the await-for-winner path rather than racing
// into a second provider call.
class SlowCountingProvider extends MockTradingProvider {
  placeMarketOrderCalls = 0;
  async placeMarketOrder(login: number, symbol: string, side: OrderSide, volume: number, opts?: OrderOpenOptions) {
    this.placeMarketOrderCalls++;
    await new Promise((r) => setTimeout(r, 50)); // hold the claim 'pending' a while
    return super.placeMarketOrder(login, symbol, side, volume, opts);
  }
}

const trading = new SlowCountingProvider();
const deps: ToolDeps = {
  gate: new AuthGate(new MockIdentityProvider()),
  trading,
};

describe("idempotency — claim-before-execute under concurrency", () => {
  it("two concurrent same-key submissions execute the provider EXACTLY once and return the same ticket", async () => {
    const t = await tokenStore.issue("client_A", 50001, "read_write");
    const key = "concurrent-key-001";
    const args = { symbol: "XAUUSD", side: "buy" as const, volume: 0.5, confirm: true, idempotencyKey: key };

    // Fire both at once — they interleave at every await point.
    const [a, b] = await Promise.all([
      placeMarketOrder(deps, t.token, args),
      placeMarketOrder(deps, t.token, args),
    ]);

    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    // The order reached the broker exactly once across both submissions.
    expect(trading.placeMarketOrderCalls).toBe(1);
    // Both callers observe the SAME order.
    if (a.ok && b.ok) {
      expect(a.data.ticket).toBe(b.data.ticket);
    }

    // Exactly one position was created for the winning order (50001 is also
    // seeded with a fixture XAUUSD position, so we count by the new ticket).
    if (a.ok) {
      const positions = await deps.trading.getOpenPositions(50001);
      expect(positions.filter((p) => p.ticket === a.data.ticket).length).toBe(1);
    }
  });

  it("ten concurrent same-key submissions still execute the provider exactly once", async () => {
    const t = await tokenStore.issue("client_A", 50001, "read_write");
    const key = "concurrent-key-002";
    const args = { symbol: "EURUSD", side: "sell" as const, volume: 0.2, confirm: true, idempotencyKey: key };

    const before = trading.placeMarketOrderCalls;
    const results = await Promise.all(
      Array.from({ length: 10 }, () => placeMarketOrder(deps, t.token, args)),
    );

    expect(results.every((r) => r.ok)).toBe(true);
    expect(trading.placeMarketOrderCalls).toBe(before + 1);
    const tickets = new Set(results.map((r) => (r.ok ? r.data.ticket : -1)));
    expect(tickets.size).toBe(1); // every caller got the one ticket
  });

  it("a fresh key after a completed one still creates a distinct order (no cross-key bleed)", async () => {
    const t = await tokenStore.issue("client_A", 50001, "read_write");
    const before = trading.placeMarketOrderCalls;
    const first = await placeMarketOrder(deps, t.token, {
      symbol: "US30", side: "buy", volume: 1, confirm: true, idempotencyKey: "distinct-key-A",
    });
    const second = await placeMarketOrder(deps, t.token, {
      symbol: "US30", side: "buy", volume: 1, confirm: true, idempotencyKey: "distinct-key-B",
    });
    expect(trading.placeMarketOrderCalls).toBe(before + 2);
    if (first.ok && second.ok) expect(first.data.ticket).not.toBe(second.data.ticket);
  });
});
