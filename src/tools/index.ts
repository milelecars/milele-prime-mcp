import { z } from "zod";
import type { TradingDataProvider } from "../providers/interfaces/trading.js";
import { AuthGate, AuthError } from "../auth/gate.js";
import type { Scope } from "../auth/tokens.js";
import { audit } from "../middleware/audit.js";
import { idempotencyStore } from "../execution/idempotency.js";

export interface ToolDeps {
  gate: AuthGate;
  trading: TradingDataProvider;
}

// A clean, caller-facing rejection raised by a tool AFTER auth has resolved —
// e.g. "ticket not found", "partial-close volume exceeds position". Its `code`
// is surfaced as the tool error and audited, instead of leaking as internal_error.
export class ToolError extends Error {
  constructor(public code: string, message?: string) {
    super(message ?? code);
  }
}

// Extra controls for WRITE tools. Read tools pass none of these and behave
// exactly as before.
export interface RunToolOptions {
  // When set, the resolved token must carry this scope or the call is denied
  // (forbidden_scope) and audited. Read tools omit it; write tools pass "read_write".
  requireScope?: Scope;
  // Write tools must be explicitly confirmed. A write call without confirm=true
  // is rejected before anything executes — confirmation_required.
  confirm?: boolean;
  // Idempotency key for order-submitting calls. A replay with the same key
  // returns the ORIGINAL result instead of executing fn a second time.
  idempotencyKey?: string;
}

// Every tool runs through this wrapper: resolve auth from the token, then run
// the tool with the resolved login. A tool can NEVER receive a login from the
// caller — it only gets the one the gate resolved. That is the isolation
// guarantee. Write tools additionally pass RunToolOptions to enforce scope,
// confirmation, and idempotency — all centralised here so no tool can skip them.
export async function runTool<T>(
  deps: ToolDeps,
  token: string,
  toolName: string,
  args: unknown,
  fn: (login: number) => Promise<T>,
  opts: RunToolOptions = {},
): Promise<{ ok: true; data: T } | { ok: false; error: string }> {
  // Captured once the gate resolves, so a later ToolError/internal error is
  // still audited against the real client + login rather than null.
  let who: { clientId: string; login: number } | null = null;
  try {
    const ctx = await deps.gate.resolve(token);
    who = { clientId: ctx.clientId, login: ctx.login };

    // 1. Scope gate — a read-only token can never reach a write path.
    //    requireScope throws AuthError("forbidden_scope"), audited below.
    if (opts.requireScope) deps.gate.requireScope(ctx, opts.requireScope);

    // 2. Confirmation gate — a privileged (write) call must be explicitly
    //    confirmed before anything executes or any order is booked.
    if (opts.requireScope === "read_write" && !opts.confirm) {
      audit({ clientId: ctx.clientId, login: ctx.login, tool: toolName, args, status: "denied", detail: "confirmation_required" });
      return { ok: false, error: "confirmation_required" };
    }

    // 3. Idempotency (claim-before-execute) for order-creating calls.
    //    CLAIM the key atomically first; only the winner executes the order.
    if (opts.idempotencyKey) {
      const key = opts.idempotencyKey;
      const claim = await idempotencyStore.claim(key, ctx.clientId, ctx.login, toolName);

      if (!claim.won) {
        // Another call owns this key. Replay its result if it has finished;
        // otherwise wait briefly for it rather than executing a duplicate.
        const settled = claim.record.status === "completed"
          ? claim.record
          : await idempotencyStore.awaitResult(key);
        if (settled && settled.status === "completed") {
          audit({ clientId: ctx.clientId, login: ctx.login, tool: toolName, args, status: "ok", detail: "idempotent_replay" });
          return { ok: true, data: settled.result as T };
        }
        // Winner still in flight after the timeout — do NOT execute; tell the
        // caller to retry. The claim is left intact for the winner to complete.
        audit({ clientId: ctx.clientId, login: ctx.login, tool: toolName, args, status: "error", detail: "in_progress" });
        return { ok: false, error: "in_progress" };
      }

      // We won the claim: execute, then record the result under the key. On
      // failure, release the claim so the same key can be retried.
      let data: T;
      try {
        data = await fn(ctx.login);
      } catch (e) {
        await idempotencyStore.release(key);
        throw e;
      }
      await idempotencyStore.complete(key, data);
      audit({ clientId: ctx.clientId, login: ctx.login, tool: toolName, args, status: "ok" });
      return { ok: true, data };
    }

    const data = await fn(ctx.login);
    audit({ clientId: ctx.clientId, login: ctx.login, tool: toolName, args, status: "ok" });
    return { ok: true, data };
  } catch (e) {
    if (e instanceof AuthError) {
      audit({ clientId: null, login: null, tool: toolName, args, status: "denied", detail: e.code });
      return { ok: false, error: e.code };
    }
    if (e instanceof ToolError) {
      // A clean post-auth rejection (bad ticket, bad volume, …). Audited with
      // the resolved identity; no idempotency record is written on failure.
      audit({ clientId: who?.clientId ?? null, login: who?.login ?? null, tool: toolName, args, status: "error", detail: e.code });
      return { ok: false, error: e.code };
    }
    audit({ clientId: who?.clientId ?? null, login: who?.login ?? null, tool: toolName, args, status: "error", detail: String(e) });
    return { ok: false, error: "internal_error" };
  }
}

// ---- Tool: get_account_summary ----
export const getAccountSummaryInput = z.object({}); // no args — login comes from the token

export function getAccountSummary(deps: ToolDeps, token: string) {
  return runTool(deps, token, "get_account_summary", {}, (login) =>
    deps.trading.getAccountSummary(login),
  );
}

// ---- Tool: get_open_positions ----
export const getOpenPositionsInput = z.object({}); // no args — login comes from the token

export function getOpenPositions(deps: ToolDeps, token: string) {
  return runTool(deps, token, "get_open_positions", {}, (login) =>
    deps.trading.getOpenPositions(login),
  );
}

// ---- Tool: get_pending_orders ----
export const getPendingOrdersInput = z.object({}); // no args — login comes from the token

export function getPendingOrders(deps: ToolDeps, token: string) {
  return runTool(deps, token, "get_pending_orders", {}, (login) =>
    deps.trading.getPendingOrders(login),
  );
}

// ---- Tool: get_trade_history ----
// Only the date window comes from the caller; the login still comes from the gate.
export const getTradeHistoryInput = z.object({
  fromIso: z.string().datetime(),
  toIso: z.string().datetime(),
});

export function getTradeHistory(deps: ToolDeps, token: string, args: unknown) {
  const parsed = getTradeHistoryInput.parse(args);
  return runTool(deps, token, "get_trade_history", parsed, (login) =>
    deps.trading.getTradeHistory(login, parsed.fromIso, parsed.toIso),
  );
}

// ---- Tool: get_quote ----
// Market data: the symbol comes from the caller; no account identifier ever does.
export const getQuoteInput = z.object({ symbol: z.string().min(1) });

export function getQuote(deps: ToolDeps, token: string, args: unknown) {
  const parsed = getQuoteInput.parse(args);
  return runTool(deps, token, "get_quote", parsed, () =>
    deps.trading.getQuote(parsed.symbol),
  );
}

// ---- Tool: get_price_history ----
// Market data: symbol/timeframe/count come from the caller; the login does not.
export const getPriceHistoryInput = z.object({
  symbol: z.string().min(1),
  timeframe: z.string().min(1),
  count: z.number().int().positive(),
});

export function getPriceHistory(deps: ToolDeps, token: string, args: unknown) {
  const parsed = getPriceHistoryInput.parse(args);
  return runTool(deps, token, "get_price_history", parsed, () =>
    deps.trading.getPriceHistory(parsed.symbol, parsed.timeframe, parsed.count),
  );
}

// ---- Tool: get_instrument_details ----
// Market data: the symbol comes from the caller; no account identifier ever does.
export const getInstrumentDetailsInput = z.object({ symbol: z.string().min(1) });

export function getInstrumentDetails(deps: ToolDeps, token: string, args: unknown) {
  const parsed = getInstrumentDetailsInput.parse(args);
  return runTool(deps, token, "get_instrument_details", parsed, () =>
    deps.trading.getInstrumentDetails(parsed.symbol),
  );
}

// ============================================================================
// WRITE TOOLS (phase 2 — Chelsea execution set)
//
// Every write tool below runs through runTool with { requireScope: "read_write",
// confirm, idempotencyKey } so it ALWAYS: rejects read-only tokens
// (forbidden_scope), requires explicit confirmation, is idempotent on
// order-creating calls, is audited, and operates ONLY on the gate-resolved
// login. The account is NEVER taken from caller input — only `ticket`/`symbol`/
// order params are. A ticket the caller doesn't own simply isn't in their book,
// which is what gives cross-account isolation for free.
// ============================================================================

// Reusable field definitions, shared by the Zod schema (validation) and the MCP
// inputSchema (the shape advertised to the model).
const confirmField = z.boolean().describe(
  "Must be true to execute. A write call without confirm=true is rejected (confirmation_required).",
);
const idempotencyField = z.string().min(1).describe(
  "Client-generated key. Replaying the same key returns the original order instead of creating a second.",
);
const slField = z.number().positive().optional().describe("Stop-loss price (optional).");
const tpField = z.number().positive().optional().describe("Take-profit price (optional).");
const trailField = z.number().positive().optional().describe("Trailing-stop distance in price (optional).");

// ---- Tool: place_market_order ----
export const placeMarketOrderShape = {
  symbol: z.string().min(1).describe("Instrument symbol, e.g. XAUUSD."),
  side: z.enum(["buy", "sell"]).describe("Order side."),
  volume: z.number().positive().describe("Lot size; must be > 0."),
  stopLoss: slField,
  takeProfit: tpField,
  trailingStop: trailField,
  confirm: confirmField,
  idempotencyKey: idempotencyField,
};
export const placeMarketOrderInput = z.object(placeMarketOrderShape);

export function placeMarketOrder(deps: ToolDeps, token: string, args: unknown) {
  const p = placeMarketOrderInput.parse(args);
  return runTool(
    deps, token, "place_market_order", p,
    (login) => deps.trading.placeMarketOrder(login, p.symbol, p.side, p.volume, {
      stopLoss: p.stopLoss, takeProfit: p.takeProfit, trailingStop: p.trailingStop,
    }),
    { requireScope: "read_write", confirm: p.confirm, idempotencyKey: p.idempotencyKey },
  );
}

// ---- Tool: place_pending_order ----
export const placePendingOrderShape = {
  symbol: z.string().min(1).describe("Instrument symbol, e.g. XAUUSD."),
  type: z.enum(["buy_limit", "sell_limit", "buy_stop", "sell_stop"]).describe("Pending order type."),
  volume: z.number().positive().describe("Lot size; must be > 0."),
  price: z.number().positive().describe("Resting price for the pending order."),
  stopLoss: slField,
  takeProfit: tpField,
  trailingStop: trailField,
  confirm: confirmField,
  idempotencyKey: idempotencyField,
};
export const placePendingOrderInput = z.object(placePendingOrderShape);

export function placePendingOrder(deps: ToolDeps, token: string, args: unknown) {
  const p = placePendingOrderInput.parse(args);
  return runTool(
    deps, token, "place_pending_order", p,
    (login) => deps.trading.placePendingOrder(login, p.symbol, p.type, p.volume, p.price, {
      stopLoss: p.stopLoss, takeProfit: p.takeProfit, trailingStop: p.trailingStop,
    }),
    { requireScope: "read_write", confirm: p.confirm, idempotencyKey: p.idempotencyKey },
  );
}

// ---- Tool: modify_position ----
// Set/change SL, TP, or trailing stop on an existing position (by ticket). Not
// order-creating, so no idempotency key. At least one level must be supplied.
export const modifyPositionShape = {
  ticket: z.number().int().positive().describe("Ticket of the position to modify."),
  stopLoss: slField,
  takeProfit: tpField,
  trailingStop: trailField,
  confirm: confirmField,
};
export const modifyPositionInput = z.object(modifyPositionShape).refine(
  (v) => v.stopLoss !== undefined || v.takeProfit !== undefined || v.trailingStop !== undefined,
  { message: "Provide at least one of stopLoss, takeProfit, trailingStop." },
);

export function modifyPosition(deps: ToolDeps, token: string, args: unknown) {
  const p = modifyPositionInput.parse(args);
  return runTool(
    deps, token, "modify_position", p,
    async (login) => {
      const positions = await deps.trading.getOpenPositions(login);
      if (!positions.some((pos) => pos.ticket === p.ticket)) {
        throw new ToolError("position_not_found", `No open position ${p.ticket} on this account.`);
      }
      return deps.trading.modifyPosition(login, p.ticket, {
        stopLoss: p.stopLoss, takeProfit: p.takeProfit, trailingStop: p.trailingStop,
      });
    },
    { requireScope: "read_write", confirm: p.confirm },
  );
}

// ---- Tool: close_position ----
// Full close (volume omitted) or partial close (volume < position size). A
// volume exceeding the position is rejected before any close is attempted.
export const closePositionShape = {
  ticket: z.number().int().positive().describe("Ticket of the position to close."),
  volume: z.number().positive().optional().describe("Volume to close; omit to close the whole position."),
  confirm: confirmField,
};
export const closePositionInput = z.object(closePositionShape);

export function closePosition(deps: ToolDeps, token: string, args: unknown) {
  const p = closePositionInput.parse(args);
  return runTool(
    deps, token, "close_position", p,
    async (login) => {
      const positions = await deps.trading.getOpenPositions(login);
      const pos = positions.find((x) => x.ticket === p.ticket);
      if (!pos) throw new ToolError("position_not_found", `No open position ${p.ticket} on this account.`);
      if (p.volume !== undefined && p.volume > pos.volume) {
        throw new ToolError("invalid_close_volume", `Cannot close ${p.volume}; position holds ${pos.volume}.`);
      }
      return deps.trading.closePosition(login, p.ticket, p.volume);
    },
    { requireScope: "read_write", confirm: p.confirm },
  );
}

// ---- Tool: cancel_order ----
// Cancel ONE pending order by ticket, OR bulk-cancel ALL pending orders for a
// symbol. Exactly one of `ticket` / `symbol` must be supplied. Returns the list
// of cancellations so a bulk cancel reports each ticket it removed.
export const cancelOrderShape = {
  ticket: z.number().int().positive().optional().describe("Ticket to cancel (single)."),
  symbol: z.string().min(1).optional().describe("Symbol whose pending orders to cancel (bulk)."),
  confirm: confirmField,
};
export const cancelOrderInput = z.object(cancelOrderShape).refine(
  (v) => (v.ticket === undefined) !== (v.symbol === undefined),
  { message: "Provide exactly one of ticket (single) or symbol (bulk)." },
);

export function cancelOrder(deps: ToolDeps, token: string, args: unknown) {
  const p = cancelOrderInput.parse(args);
  return runTool(
    deps, token, "cancel_order", p,
    async (login) => {
      const orders = await deps.trading.getPendingOrders(login);
      if (p.ticket !== undefined) {
        if (!orders.some((o) => o.ticket === p.ticket)) {
          throw new ToolError("order_not_found", `No pending order ${p.ticket} on this account.`);
        }
        const result = await deps.trading.cancelOrder(login, p.ticket);
        return { cancelled: 1, orders: [result] };
      }
      // Bulk: cancel every pending order matching the symbol for THIS account.
      const sym = p.symbol!.toUpperCase();
      const targets = orders.filter((o) => o.symbol.toUpperCase() === sym);
      const results = [];
      for (const o of targets) results.push(await deps.trading.cancelOrder(login, o.ticket));
      return { cancelled: results.length, orders: results };
    },
    { requireScope: "read_write", confirm: p.confirm },
  );
}
