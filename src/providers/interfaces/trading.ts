// The trading-data layer. The MT5 Manager API adapter implements this for real;
// the mock implements it for now. Phase 1 is READ-ONLY; phase 2 adds the WRITE
// methods at the bottom of this interface. Every write goes through the
// read_write scope check + confirmation + idempotency gate in runTool — adding a
// method here is a conscious, audited decision, never an accident.

export interface AccountSummary {
  login: number;
  balance: number;
  equity: number;
  margin: number;
  freeMargin: number;
  floatingPnL: number;
  currency: string;
}

export interface Position {
  ticket: number;
  symbol: string;
  type: "buy" | "sell";
  volume: number;
  openPrice: number;
  currentPrice: number;
  profit: number;
  // Optional protective levels — set at open or via modify_position.
  stopLoss?: number;
  takeProfit?: number;
  trailingStop?: number;   // distance in price, not an absolute level
}

export interface PendingOrder {
  ticket: number;
  symbol: string;
  type: "buy_limit" | "sell_limit" | "buy_stop" | "sell_stop";
  volume: number;
  price: number;
  stopLoss?: number;
  takeProfit?: number;
  trailingStop?: number;
}

export interface Deal {
  ticket: number;
  symbol: string;
  type: "buy" | "sell";
  volume: number;
  price: number;
  profit: number;
  closedAt: string; // ISO
}

export interface Quote {
  symbol: string;
  bid: number;
  ask: number;
  time: string; // ISO
}

// NOTE: there is deliberately no getPriceHistory / PriceBar here.
// The MT5 access server's Web API exposes NO chart/bars command — CHART_GET,
// CHART_REQUEST, BAR_GET, RATE_GET, TICK_HISTORY and ~50 other spellings were
// all rejected by the live server while every real command answered. Rather
// than ship an MCP tool that always fails, the capability is absent from the
// product surface. Re-adding it requires a separate feed (MT5 Gateway/datafeed
// API or the broker's history service), not a change here.

export interface InstrumentDetails {
  symbol: string;
  digits: number;
  contractSize: number;
  minVolume: number;
  maxVolume: number;
}

// Transport diagnostics surfaced on /health so an operator can tell "the broker
// socket is refused" apart from "the app is down" without reading logs.
export interface ProviderHealth {
  /** False when required connection config is missing/unparseable. */
  configured: boolean;
  endpoint: string;
  state: "never_connected" | "connected" | "disconnected" | "error";
  transport?: string;
  lastConnectedAt?: string;
  /** Populated whenever the last dial failed — e.g. ECONNREFUSED, ETIMEDOUT. */
  lastError?: string;
}

// ---- WRITE-side types (phase 2) ----

export type OrderSide = "buy" | "sell";
export type PendingOrderType = PendingOrder["type"]; // buy_limit | sell_limit | buy_stop | sell_stop

// Outcome of any order-mutating call. `ticket` is the server-side order/position
// ticket; `status` reflects what the operation did. Optional fields echo back
// what was actually booked so the caller (and the audit log) can confirm it.
export interface OrderResult {
  ticket: number;
  status: "filled" | "placed" | "modified" | "closed" | "cancelled";
  symbol?: string;
  volume?: number;          // for close: the volume actually closed
  price?: number;           // fill price (market) or resting price (pending/modify)
  remainingVolume?: number; // for a PARTIAL close: volume left on the position
}

// Protective levels attachable when OPENING an order. Any omitted field means
// "no level of that kind". A trailing stop is a distance, not an absolute price.
export interface OrderOpenOptions {
  stopLoss?: number;
  takeProfit?: number;
  trailingStop?: number;
}

// Stop-loss / take-profit / trailing changes for an EXISTING position. Any field
// omitted leaves that level untouched.
export interface PositionModification {
  stopLoss?: number;
  takeProfit?: number;
  trailingStop?: number;
}

export interface TradingDataProvider {
  getAccountSummary(login: number): Promise<AccountSummary | null>;
  getOpenPositions(login: number): Promise<Position[]>;
  getPendingOrders(login: number): Promise<PendingOrder[]>;
  getTradeHistory(login: number, fromIso: string, toIso: string): Promise<Deal[]>;
  getQuote(symbol: string): Promise<Quote | null>;
  getInstrumentDetails(symbol: string): Promise<InstrumentDetails | null>;

  // Optional transport diagnostics for /health. A provider with a live socket
  // underneath (the MT5 adapter) reports its connection state here; the mock
  // has no transport and omits it.
  getHealth?(): ProviderHealth;
  // Opens the transport ahead of first use. Failure is never fatal — the
  // server must boot whether or not the broker is reachable.
  warmUp?(): Promise<void>;
  close?(): Promise<void>;

  // ---- WRITE operations (phase 2). Each is reachable ONLY behind a read_write
  // token + confirmation + idempotency gate; the login is always the gate's. ----
  placeMarketOrder(login: number, symbol: string, side: OrderSide, volume: number, opts?: OrderOpenOptions): Promise<OrderResult>;
  placePendingOrder(login: number, symbol: string, type: PendingOrderType, volume: number, price: number, opts?: OrderOpenOptions): Promise<OrderResult>;
  modifyPosition(login: number, ticket: number, mod: PositionModification): Promise<OrderResult>;
  // volume omitted (or >= position size) ⇒ full close; a smaller volume ⇒ partial.
  closePosition(login: number, ticket: number, volume?: number): Promise<OrderResult>;
  cancelOrder(login: number, ticket: number): Promise<OrderResult>;
}
