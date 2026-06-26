import type {
  TradingDataProvider, AccountSummary, Position, PendingOrder, Deal, Quote,
  PriceBar, InstrumentDetails, OrderSide, PendingOrderType, OrderResult,
  PositionModification, OrderOpenOptions,
} from "../interfaces/trading.js";

// REAL MT5 Manager API adapter. Stubbed today. The Manager API is privileged
// and account-wide — these methods are always called with a login already
// resolved + authorized upstream by the auth gate. This adapter must NEVER be
// reachable with a login that didn't come from the gate.
export class MT5TradingProvider implements TradingDataProvider {
  constructor(private baseUrl: string, private login: string, private password: string) {}

  async getAccountSummary(_login: number): Promise<AccountSummary | null> {
    throw new Error("MT5TradingProvider.getAccountSummary not wired yet");
  }
  async getOpenPositions(_login: number): Promise<Position[]> {
    throw new Error("MT5TradingProvider.getOpenPositions not wired yet");
  }
  async getPendingOrders(_login: number): Promise<PendingOrder[]> {
    throw new Error("MT5TradingProvider.getPendingOrders not wired yet");
  }
  async getTradeHistory(_login: number, _from: string, _to: string): Promise<Deal[]> {
    throw new Error("MT5TradingProvider.getTradeHistory not wired yet");
  }
  async getQuote(_symbol: string): Promise<Quote | null> {
    throw new Error("MT5TradingProvider.getQuote not wired yet");
  }
  async getPriceHistory(_symbol: string, _timeframe: string, _count: number): Promise<PriceBar[]> {
    throw new Error("MT5TradingProvider.getPriceHistory not wired yet");
  }
  async getInstrumentDetails(_symbol: string): Promise<InstrumentDetails | null> {
    throw new Error("MT5TradingProvider.getInstrumentDetails not wired yet");
  }

  // ---- WRITE operations: stubbed. These must NOT go live until compliance
  // sign-off (see the execution-foundation work). The gate + idempotency layer
  // is built and tested against the mock; this adapter stays inert until then. ----
  async placeMarketOrder(_login: number, _symbol: string, _side: OrderSide, _volume: number, _opts?: OrderOpenOptions): Promise<OrderResult> {
    throw new Error("MT5TradingProvider.placeMarketOrder not wired yet");
  }
  async placePendingOrder(_login: number, _symbol: string, _type: PendingOrderType, _volume: number, _price: number, _opts?: OrderOpenOptions): Promise<OrderResult> {
    throw new Error("MT5TradingProvider.placePendingOrder not wired yet");
  }
  async modifyPosition(_login: number, _ticket: number, _mod: PositionModification): Promise<OrderResult> {
    throw new Error("MT5TradingProvider.modifyPosition not wired yet");
  }
  async closePosition(_login: number, _ticket: number, _volume?: number): Promise<OrderResult> {
    throw new Error("MT5TradingProvider.closePosition not wired yet");
  }
  async cancelOrder(_login: number, _ticket: number): Promise<OrderResult> {
    throw new Error("MT5TradingProvider.cancelOrder not wired yet");
  }
}
