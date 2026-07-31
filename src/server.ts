import express, { type Request } from "express";
import { z, ZodError } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { config } from "./config/env.js";
import { makeIdentityProvider, makeTradingProvider } from "./providers/factory.js";
import { AuthGate } from "./auth/gate.js";
import { connectRouter } from "./routes/connect.js";
import {
  getAccountSummary, getOpenPositions, getPendingOrders, getTradeHistory,
  getQuote, getInstrumentDetails,
  placeMarketOrder, placePendingOrder, modifyPosition, closePosition, cancelOrder,
  placeMarketOrderShape, placePendingOrderShape, modifyPositionShape,
  closePositionShape, cancelOrderShape,
  type ToolDeps,
} from "./tools/index.js";

const identity = makeIdentityProvider();
const trading = makeTradingProvider();
const gate = new AuthGate(identity);
const deps: ToolDeps = { gate, trading };

const app = express();
app.use(express.json());

// `ok` reflects THIS service being up, not the broker. A refused MT5 socket
// must not fail the Railway health check and trigger a restart loop — the
// server is healthy and serving, the upstream is not. Read `mt5.state` for
// that. GET /health?probe=1 forces a live dial attempt instead of reporting
// the last known state, for diagnosing egress/allowlist problems on demand.
app.get("/health", async (req, res) => {
  if (req.query.probe === "1" && trading.warmUp) await trading.warmUp();
  res.json({
    ok: true,
    identity: config.identityProvider,
    trading: config.tradingProvider,
    ...(trading.getHealth ? { mt5: trading.getHealth() } : {}),
  });
});

// CRM "Connect AI Assistant" flow — real scoped-token issuance (replaces the old
// /dev/connect stub). Mounted separately from /mcp. Tokens are minted here; the
// identity provider only authenticates the client and confirms ownership/status.
app.use("/connect", connectRouter({ identity, gate, mcpBaseUrl: config.publicUrl }));

// Pull the opaque token out of the Authorization header. The gate resolves
// identity from THIS token alone — the AI never supplies a login.
function bearer(req: Request): string {
  return (req.headers.authorization ?? "").replace(/^Bearer /, "");
}

// Wrap a tool result as MCP tool content. A denied/errored call still returns
// 200 at the transport layer but is flagged isError so the model sees it failed.
function toContent(result: { ok: true; data: unknown } | { ok: false; error: string }) {
  if (result.ok) {
    return { content: [{ type: "text" as const, text: JSON.stringify(result.data) }] };
  }
  return {
    content: [{ type: "text" as const, text: JSON.stringify({ error: result.error }) }],
    isError: true,
  };
}

// Wrapper for WRITE tools: the cross-field validation (e.g. cancel_order's
// "exactly one of ticket/symbol") lives in the tool's Zod schema, not the MCP
// inputSchema, so a violation surfaces here as a ZodError. Translate it into a
// clean invalid_args result rather than a transport-level crash.
async function callWrite(
  fn: () => Promise<{ ok: true; data: unknown } | { ok: false; error: string }>,
) {
  try {
    return toContent(await fn());
  } catch (e) {
    if (e instanceof ZodError) return toContent({ ok: false, error: "invalid_args" });
    throw e;
  }
}

// Build a fresh MCP server bound to ONE request's bearer token. Every tool
// handler funnels through the existing tool functions in src/tools/index.ts,
// so the gate + audit in runTool are reused unchanged — this is a transport
// swap, not a logic change.
function buildMcpServer(token: string): McpServer {
  const server = new McpServer({ name: "milele-mcp", version: "0.1.0" });

  // ---- Account-scoped tools: NO account args; login comes from the token. ----
  server.registerTool(
    "get_account_summary",
    { description: "Balance, equity, margin and floating P&L for the caller's own account.", inputSchema: {} },
    async () => toContent(await getAccountSummary(deps, token)),
  );

  server.registerTool(
    "get_open_positions",
    { description: "Currently open positions for the caller's own account.", inputSchema: {} },
    async () => toContent(await getOpenPositions(deps, token)),
  );

  server.registerTool(
    "get_pending_orders",
    { description: "Pending (limit/stop) orders for the caller's own account.", inputSchema: {} },
    async () => toContent(await getPendingOrders(deps, token)),
  );

  server.registerTool(
    "get_trade_history",
    {
      description: "Closed deals for the caller's own account within a date window.",
      inputSchema: {
        fromIso: z.string().datetime().describe("Window start, ISO 8601."),
        toIso: z.string().datetime().describe("Window end, ISO 8601."),
      },
    },
    async (args) => toContent(await getTradeHistory(deps, token, args)),
  );

  // ---- Market-data tools: symbol/timeframe args; NEVER an account identifier. ----
  server.registerTool(
    "get_quote",
    {
      description: "Current bid/ask quote for a symbol.",
      inputSchema: { symbol: z.string().min(1).describe("Instrument symbol, e.g. XAUUSD.") },
    },
    async (args) => toContent(await getQuote(deps, token, args)),
  );

  // No get_price_history tool: the MT5 access server's Web API exposes no
  // chart/bars command, so there is nothing to serve. Registering it would
  // advertise a capability that always fails.

  server.registerTool(
    "get_instrument_details",
    {
      description: "Contract specification (digits, contract size, volume limits) for a symbol.",
      inputSchema: { symbol: z.string().min(1).describe("Instrument symbol, e.g. XAUUSD.") },
    },
    async (args) => toContent(await getInstrumentDetails(deps, token, args)),
  );

  // ---- WRITE tools (read_write scope + confirm + idempotency, enforced in
  // runTool). The login is ALWAYS the gate's; callers pass only order params. ----
  server.registerTool(
    "place_market_order",
    {
      description: "Open a market order on the caller's own account. Requires confirm=true, a read_write token, and an idempotencyKey.",
      inputSchema: placeMarketOrderShape,
    },
    async (args) => callWrite(() => placeMarketOrder(deps, token, args)),
  );

  server.registerTool(
    "place_pending_order",
    {
      description: "Place a pending (limit/stop) order on the caller's own account. Requires confirm=true, a read_write token, and an idempotencyKey.",
      inputSchema: placePendingOrderShape,
    },
    async (args) => callWrite(() => placePendingOrder(deps, token, args)),
  );

  server.registerTool(
    "modify_position",
    {
      description: "Set or change SL / TP / trailing stop on an existing position by ticket. Requires confirm=true and a read_write token.",
      inputSchema: modifyPositionShape,
    },
    async (args) => callWrite(() => modifyPosition(deps, token, args)),
  );

  server.registerTool(
    "close_position",
    {
      description: "Close a position by ticket — full, or partial via volume. Requires confirm=true and a read_write token.",
      inputSchema: closePositionShape,
    },
    async (args) => callWrite(() => closePosition(deps, token, args)),
  );

  server.registerTool(
    "cancel_order",
    {
      description: "Cancel a pending order by ticket, or bulk-cancel all pending orders for a symbol. Requires confirm=true and a read_write token.",
      inputSchema: cancelOrderShape,
    },
    async (args) => callWrite(() => cancelOrder(deps, token, args)),
  );

  return server;
}

// The MCP endpoint. Stateless (no session): each POST builds a one-shot server
// + transport bound to that request's token, handles the request, and tears
// both down. The bearer token flows straight through to runTool/the gate.
app.post("/mcp", async (req, res) => {
  const server = buildMcpServer(bearer(req));
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    console.error(JSON.stringify({ mcp_error: String(err) }));
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal server error" },
        id: null,
      });
    }
  }
});

// Last-resort backstop. Individual async paths handle their own failures, but a
// single missed rejection anywhere would otherwise terminate the process and
// crash-loop the Railway deployment. Log it and stay up — a serving process
// with one failed request beats a restarting one.
process.on("unhandledRejection", (reason) => {
  console.error(JSON.stringify({ unhandled_rejection: String(reason) }));
});

const port = config.port;
app.listen(port, () => {
  console.log(`milele-mcp listening on :${port} (identity=${config.identityProvider}, trading=${config.tradingProvider})`);

  // Open the broker socket in the background so /health has a real answer
  // without waiting for the first tool call. Fire-and-forget on purpose: the
  // provider swallows the failure, so an unreachable MT5 server can never stop
  // this process from booting.
  void trading.warmUp?.().then(() => {
    const h = trading.getHealth?.();
    if (h) console.log(JSON.stringify({ mt5_boot_state: h }));
  });
});

export { app, deps, buildMcpServer };
