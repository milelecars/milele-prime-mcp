import type {
  TradingDataProvider, AccountSummary, Position, PendingOrder, Deal, Quote,
  PriceBar, InstrumentDetails, OrderSide, PendingOrderType, OrderResult,
  PositionModification, OrderOpenOptions,
} from "../interfaces/trading.js";

// Data is keyed by login so each account returns its OWN data — this is what
// lets the isolation test prove that client_B's token never sees 50001's data.
const SUMMARIES: Record<number, AccountSummary> = {
  50001: { login: 50001, balance: 10000, equity: 10250, margin: 500, freeMargin: 9750, floatingPnL: 250, currency: "USD" },
  50002: { login: 50002, balance: 3200, equity: 3140, margin: 200, freeMargin: 2940, floatingPnL: -60, currency: "USD" },
  50003: { login: 50003, balance: 0, equity: 0, margin: 0, freeMargin: 0, floatingPnL: 0, currency: "USD" },
};

const POSITIONS: Record<number, Position[]> = {
  50001: [{ ticket: 1, symbol: "XAUUSD", type: "buy", volume: 0.5, openPrice: 2310.5, currentPrice: 2315.5, profit: 250 }],
  50002: [{ ticket: 2, symbol: "EURUSD", type: "sell", volume: 0.2, openPrice: 1.0850, currentPrice: 1.0853, profit: -60 }],
  50003: [],
};

const ORDERS: Record<number, PendingOrder[]> = {
  50001: [{ ticket: 11, symbol: "US30", type: "buy_limit", volume: 1, price: 38000 }],
  50002: [], 50003: [],
};

const QUOTES: Record<string, Quote> = {
  XAUUSD: { symbol: "XAUUSD", bid: 2315.30, ask: 2315.70, time: new Date().toISOString() },
  EURUSD: { symbol: "EURUSD", bid: 1.0852, ask: 1.0853, time: new Date().toISOString() },
  US30:   { symbol: "US30",   bid: 38010,  ask: 38012,  time: new Date().toISOString() },
};

// Market data is NOT account-scoped — it is keyed by symbol, identical for every
// caller. The login still flows through the gate (every call is authenticated),
// it just doesn't select which bars/instrument come back.
const PRICE_BARS: Record<string, PriceBar[]> = {
  XAUUSD: [
    { time: "2026-06-20T00:00:00.000Z", open: 2308.0, high: 2317.5, low: 2305.2, close: 2315.0 },
    { time: "2026-06-21T00:00:00.000Z", open: 2315.0, high: 2320.1, low: 2311.8, close: 2312.4 },
    { time: "2026-06-22T00:00:00.000Z", open: 2312.4, high: 2318.9, low: 2310.0, close: 2315.5 },
  ],
  EURUSD: [
    { time: "2026-06-20T00:00:00.000Z", open: 1.0840, high: 1.0861, low: 1.0832, close: 1.0855 },
    { time: "2026-06-21T00:00:00.000Z", open: 1.0855, high: 1.0868, low: 1.0848, close: 1.0852 },
    { time: "2026-06-22T00:00:00.000Z", open: 1.0852, high: 1.0859, low: 1.0845, close: 1.0853 },
  ],
  US30: [
    { time: "2026-06-20T00:00:00.000Z", open: 37950, high: 38120, low: 37900, close: 38010 },
    { time: "2026-06-21T00:00:00.000Z", open: 38010, high: 38150, low: 37980, close: 38090 },
    { time: "2026-06-22T00:00:00.000Z", open: 38090, high: 38200, low: 38000, close: 38012 },
  ],
};

const INSTRUMENTS: Record<string, InstrumentDetails> = {
  XAUUSD: { symbol: "XAUUSD", digits: 2, contractSize: 100,    minVolume: 0.01, maxVolume: 50 },
  EURUSD: { symbol: "EURUSD", digits: 5, contractSize: 100000, minVolume: 0.01, maxVolume: 100 },
  US30:   { symbol: "US30",   digits: 1, contractSize: 1,      minVolume: 0.1,  maxVolume: 200 },
};

// Tickets for newly-created mock orders start well above the seeded fixtures
// (1, 2, 11, 900) so a new order never collides with existing test data.
let nextTicket = 1000;

export class MockTradingProvider implements TradingDataProvider {
  async getAccountSummary(login: number) { return SUMMARIES[login] ?? null; }
  async getOpenPositions(login: number) { return POSITIONS[login] ?? []; }
  async getPendingOrders(login: number) { return ORDERS[login] ?? []; }
  async getTradeHistory(login: number, _from: string, _to: string): Promise<Deal[]> {
    if (login === 50001) return [{ ticket: 900, symbol: "XAUUSD", type: "sell", volume: 0.5, price: 2305, profit: 120, closedAt: new Date(Date.now() - 86400000).toISOString() }];
    return [];
  }
  async getQuote(symbol: string) { return QUOTES[symbol.toUpperCase()] ?? null; }
  async getPriceHistory(symbol: string, _timeframe: string, count: number): Promise<PriceBar[]> {
    const bars = PRICE_BARS[symbol.toUpperCase()] ?? [];
    return count > 0 ? bars.slice(-count) : bars;
  }
  async getInstrumentDetails(symbol: string) { return INSTRUMENTS[symbol.toUpperCase()] ?? null; }

  // ---- WRITE operations: mutate the in-memory book and return a realistic
  // result. These exist so the execution gate (scope + confirm + idempotency)
  // can be exercised end to end; they are NOT yet exposed over the transport. ----

  async placeMarketOrder(login: number, symbol: string, side: OrderSide, volume: number, opts: OrderOpenOptions = {}): Promise<OrderResult> {
    const sym = symbol.toUpperCase();
    const quote = QUOTES[sym];
    const fillPrice = quote ? (side === "buy" ? quote.ask : quote.bid) : 0;
    const ticket = nextTicket++;
    const book = (POSITIONS[login] ??= []);
    book.push({
      ticket, symbol: sym, type: side, volume, openPrice: fillPrice, currentPrice: fillPrice, profit: 0,
      stopLoss: opts.stopLoss, takeProfit: opts.takeProfit, trailingStop: opts.trailingStop,
    });
    return { ticket, status: "filled", symbol: sym, volume, price: fillPrice };
  }

  async placePendingOrder(login: number, symbol: string, type: PendingOrderType, volume: number, price: number, opts: OrderOpenOptions = {}): Promise<OrderResult> {
    const sym = symbol.toUpperCase();
    const ticket = nextTicket++;
    const book = (ORDERS[login] ??= []);
    book.push({
      ticket, symbol: sym, type, volume, price,
      stopLoss: opts.stopLoss, takeProfit: opts.takeProfit, trailingStop: opts.trailingStop,
    });
    return { ticket, status: "placed", symbol: sym, volume, price };
  }

  async modifyPosition(login: number, ticket: number, mod: PositionModification): Promise<OrderResult> {
    const pos = (POSITIONS[login] ?? []).find((p) => p.ticket === ticket);
    if (!pos) throw new Error(`position ${ticket} not found for ${login}`);
    // Apply only the levels supplied; omitted fields are left untouched.
    if (mod.stopLoss !== undefined) pos.stopLoss = mod.stopLoss;
    if (mod.takeProfit !== undefined) pos.takeProfit = mod.takeProfit;
    if (mod.trailingStop !== undefined) pos.trailingStop = mod.trailingStop;
    return { ticket, status: "modified", symbol: pos.symbol, volume: pos.volume, price: pos.currentPrice };
  }

  async closePosition(login: number, ticket: number, volume?: number): Promise<OrderResult> {
    const book = POSITIONS[login] ?? [];
    const idx = book.findIndex((p) => p.ticket === ticket);
    if (idx === -1) throw new Error(`position ${ticket} not found for ${login}`);
    const pos = book[idx];
    // Partial close: a positive volume smaller than the position reduces it in
    // place and leaves the rest open. Otherwise the whole position is removed.
    if (volume !== undefined && volume < pos.volume) {
      pos.volume = Number((pos.volume - volume).toFixed(8));
      return { ticket, status: "closed", symbol: pos.symbol, volume, price: pos.currentPrice, remainingVolume: pos.volume };
    }
    book.splice(idx, 1);
    return { ticket, status: "closed", symbol: pos.symbol, volume: pos.volume, price: pos.currentPrice, remainingVolume: 0 };
  }

  async cancelOrder(login: number, ticket: number): Promise<OrderResult> {
    const book = ORDERS[login] ?? [];
    const idx = book.findIndex((o) => o.ticket === ticket);
    if (idx === -1) throw new Error(`order ${ticket} not found for ${login}`);
    const [ord] = book.splice(idx, 1);
    return { ticket, status: "cancelled", symbol: ord.symbol, volume: ord.volume, price: ord.price };
  }
}
