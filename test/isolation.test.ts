import { describe, it, expect } from "vitest";
import { MockIdentityProvider } from "../src/providers/mock/identity.js";
import { MockTradingProvider } from "../src/providers/mock/trading.js";
import { AuthGate } from "../src/auth/gate.js";
import { tokenStore } from "../src/auth/tokens.js";
import {
  getAccountSummary, getOpenPositions, getPendingOrders, getTradeHistory,
  getQuote, getPriceHistory, getInstrumentDetails, type ToolDeps,
} from "../src/tools/index.js";

const deps: ToolDeps = {
  gate: new AuthGate(new MockIdentityProvider()),
  trading: new MockTradingProvider(),
};

describe("auth + isolation", () => {
  it("client_A reads ONLY their own account (50001)", async () => {
    const t = await tokenStore.issue("client_A", 50001, "read");
    const r = await getAccountSummary(deps, t.token);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.data?.login).toBe(50001);
  });

  it("client_B reads ONLY their own account (50002), never A's", async () => {
    const t = await tokenStore.issue("client_B", 50002, "read");
    const r = await getAccountSummary(deps, t.token);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.data?.login).toBe(50002);
      expect(r.data?.balance).not.toBe(10000); // 10000 is A's balance
    }
  });

  it("a forged token bound to A's login but issued to B is rejected by the CRM check", async () => {
    // Simulate tampering: a token claiming client_B owns login 50001.
    const forged = await tokenStore.issue("client_B", 50001, "read");
    const r = await getAccountSummary(deps, forged.token);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe("account_not_owned");
  });

  it("revoked token is rejected", async () => {
    const t = await tokenStore.issue("client_A", 50001, "read");
    await tokenStore.revoke(t.token);
    const r = await getAccountSummary(deps, t.token);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe("invalid_token");
  });

  it("suspended / non-KYC account is blocked even with a valid token", async () => {
    const t = await tokenStore.issue("client_C", 50003, "read");
    const r = await getAccountSummary(deps, t.token);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe("account_not_live");
  });

  it("garbage token is rejected", async () => {
    const r = await getAccountSummary(deps, "mp_not_a_real_token");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe("invalid_token");
  });
});

describe("per-tool isolation", () => {
  it("get_open_positions returns ONLY the caller's positions", async () => {
    const t = await tokenStore.issue("client_B", 50002, "read");
    const r = await getOpenPositions(deps, t.token);
    expect(r.ok).toBe(true);
    if (r.ok) {
      // B holds EURUSD; A's XAUUSD must never leak in.
      expect(r.data.map((p) => p.symbol)).toEqual(["EURUSD"]);
      expect(r.data.some((p) => p.symbol === "XAUUSD")).toBe(false);
    }
  });

  it("get_open_positions rejects a garbage token", async () => {
    const r = await getOpenPositions(deps, "mp_not_a_real_token");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe("invalid_token");
  });

  it("get_pending_orders returns ONLY the caller's orders", async () => {
    // A has a US30 buy_limit; B has none. Each sees only their own.
    const ta = await tokenStore.issue("client_A", 50001, "read");
    const tb = await tokenStore.issue("client_B", 50002, "read");
    const ra = await getPendingOrders(deps, ta.token);
    const rb = await getPendingOrders(deps, tb.token);
    expect(ra.ok && rb.ok).toBe(true);
    if (ra.ok) expect(ra.data.map((o) => o.symbol)).toEqual(["US30"]);
    if (rb.ok) expect(rb.data).toEqual([]); // A's order must not leak to B
  });

  it("get_pending_orders rejects a garbage token", async () => {
    const r = await getPendingOrders(deps, "mp_not_a_real_token");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe("invalid_token");
  });

  it("get_trade_history returns ONLY the caller's deals", async () => {
    const from = "2026-06-01T00:00:00.000Z";
    const to = "2026-06-30T00:00:00.000Z";
    const ta = await tokenStore.issue("client_A", 50001, "read");
    const tb = await tokenStore.issue("client_B", 50002, "read");
    const ra = await getTradeHistory(deps, ta.token, { fromIso: from, toIso: to });
    const rb = await getTradeHistory(deps, tb.token, { fromIso: from, toIso: to });
    expect(ra.ok && rb.ok).toBe(true);
    if (ra.ok) expect(ra.data.map((d) => d.ticket)).toEqual([900]);
    if (rb.ok) expect(rb.data).toEqual([]); // A's deal 900 must not leak to B
  });

  it("get_trade_history rejects a garbage token", async () => {
    const r = await getTradeHistory(deps, "mp_not_a_real_token", {
      fromIso: "2026-06-01T00:00:00.000Z",
      toIso: "2026-06-30T00:00:00.000Z",
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe("invalid_token");
  });

  it("get_quote (market data) returns the symbol's bid/ask for a valid token", async () => {
    // Market data is not account-scoped, but the call is still authenticated:
    // any live account's token may read it, and every caller sees the same quote.
    const t = await tokenStore.issue("client_A", 50001, "read");
    const r = await getQuote(deps, t.token, { symbol: "XAUUSD" });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.data?.symbol).toBe("XAUUSD");
      expect(r.data?.bid).toBe(2315.30);
      expect(r.data?.ask).toBe(2315.70);
      expect(typeof r.data?.time).toBe("string");
    }
  });

  it("get_quote (market data) rejects a garbage token", async () => {
    const r = await getQuote(deps, "mp_not_a_real_token", { symbol: "XAUUSD" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe("invalid_token");
  });

  it("get_quote (market data) rejects a revoked token", async () => {
    const t = await tokenStore.issue("client_A", 50001, "read");
    await tokenStore.revoke(t.token);
    const r = await getQuote(deps, t.token, { symbol: "XAUUSD" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe("invalid_token");
  });

  it("get_price_history (market data) returns the requested number of bars for a valid token", async () => {
    const t = await tokenStore.issue("client_A", 50001, "read");
    const r = await getPriceHistory(deps, t.token, {
      symbol: "XAUUSD", timeframe: "D1", count: 2,
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      // Mock has 3 XAUUSD bars; count=2 returns the most recent 2.
      expect(r.data.length).toBe(2);
      expect(r.data.map((b) => b.close)).toEqual([2312.4, 2315.5]);
      expect(r.data[r.data.length - 1].time).toBe("2026-06-22T00:00:00.000Z");
    }
  });

  it("get_price_history (market data) rejects a garbage token", async () => {
    const r = await getPriceHistory(deps, "mp_not_a_real_token", {
      symbol: "XAUUSD", timeframe: "D1", count: 3,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe("invalid_token");
  });

  it("get_price_history (market data) rejects a revoked token", async () => {
    const t = await tokenStore.issue("client_A", 50001, "read");
    await tokenStore.revoke(t.token);
    const r = await getPriceHistory(deps, t.token, {
      symbol: "XAUUSD", timeframe: "D1", count: 3,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe("invalid_token");
  });

  it("get_instrument_details (market data) returns the instrument spec for a valid token", async () => {
    const t = await tokenStore.issue("client_A", 50001, "read");
    const r = await getInstrumentDetails(deps, t.token, { symbol: "XAUUSD" });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.data).toEqual({
        symbol: "XAUUSD", digits: 2, contractSize: 100, minVolume: 0.01, maxVolume: 50,
      });
    }
  });

  it("get_instrument_details (market data) rejects a garbage token", async () => {
    const r = await getInstrumentDetails(deps, "mp_not_a_real_token", { symbol: "XAUUSD" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe("invalid_token");
  });

  it("get_instrument_details (market data) rejects a revoked token", async () => {
    const t = await tokenStore.issue("client_A", 50001, "read");
    await tokenStore.revoke(t.token);
    const r = await getInstrumentDetails(deps, t.token, { symbol: "XAUUSD" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe("invalid_token");
  });
});
