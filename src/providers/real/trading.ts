import type {
  TradingDataProvider, AccountSummary, Position, PendingOrder, Deal, Quote,
  PriceBar, InstrumentDetails, OrderSide, PendingOrderType, OrderResult,
  PositionModification, OrderOpenOptions,
} from "../interfaces/trading.js";
import {
  MT5Connection, MT5CommandError, MT5UnsupportedError, RETCODE_NOT_FOUND,
  type MT5ConnectionOptions,
} from "./mt5/connection.js";
import { responseJson } from "./mt5/protocol.js";

// REAL MT5 Manager API adapter — READ SIDE ONLY (phase 1).
//
// The Manager API is privileged and account-wide: the shared socket underneath
// authenticates as the manager and can see every account on the server. These
// methods are always called with a login already resolved + authorized upstream
// by the auth gate, and they query ONLY that login. This adapter must NEVER be
// reachable with a login that didn't come from the gate.
//
// Every command name, parameter name and response field below was verified
// against the live access server (see scripts/mt5-read-verify.ts) rather than
// taken from memory. Where the live test account was flat and a shape could not
// be observed, that is called out inline.

/**
 * MT5 carries volumes as integers, not lots. Verified on EURUSD, where the
 * symbol record reports VolumeMin=100 for a 0.01-lot minimum (=> 10 000 units
 * per lot) and VolumeMinExt=1000000 for the same 0.01 lots (=> 1e8 per lot).
 * The two agree, which is what pins the scale.
 */
const VOLUME_UNITS_PER_LOT = 10_000;
const VOLUME_EXT_UNITS_PER_LOT = 100_000_000;

/** MT5 order/position type enum, as it appears in the `Type`/`Action` fields. */
const ORDER_TYPE_BUY_LIMIT = 2;
const ORDER_TYPE_SELL_LIMIT = 3;
const ORDER_TYPE_BUY_STOP = 4;
const ORDER_TYPE_SELL_STOP = 5;

const PENDING_TYPES: Record<number, PendingOrderType> = {
  [ORDER_TYPE_BUY_LIMIT]: "buy_limit",
  [ORDER_TYPE_SELL_LIMIT]: "sell_limit",
  [ORDER_TYPE_BUY_STOP]: "buy_stop",
  [ORDER_TYPE_SELL_STOP]: "sell_stop",
};

/** A raw MT5 record: every value arrives as a string, nested arrays aside. */
type Record_ = Record<string, unknown>;

/** First present key wins. MT5 record field names vary slightly across builds. */
function pick(rec: Record_, ...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = rec[k];
    if (v !== undefined && v !== null && v !== "") return String(v);
  }
  return undefined;
}

function num(rec: Record_, ...keys: string[]): number {
  const v = pick(rec, ...keys);
  if (v === undefined) return 0;
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/** Optional price level: MT5 writes 0 for "no level set", which is not a price. */
function priceLevel(rec: Record_, ...keys: string[]): number | undefined {
  const n = num(rec, ...keys);
  return n > 0 ? n : undefined;
}

/** Integer MT5 volume -> lots, preferring the extended-precision field. */
function toLots(rec: Record_, extKey: string, key: string): number {
  const ext = pick(rec, extKey);
  if (ext !== undefined && Number(ext) > 0) return Number(ext) / VOLUME_EXT_UNITS_PER_LOT;
  return num(rec, key) / VOLUME_UNITS_PER_LOT;
}

/** MT5 timestamps are unix seconds (some records also carry a *Msc sibling). */
function toIso(seconds: number): string {
  return new Date(seconds * 1000).toISOString();
}

/** Page size for the paginated *_GET_PAGE commands. */
const PAGE_SIZE = 500;

export class MT5TradingProvider implements TradingDataProvider {
  private readonly conn: MT5Connection;
  /** group -> deposit currency. Group config is static; one lookup per group. */
  private readonly currencyByGroup = new Map<string, string>();

  constructor(opts: MT5ConnectionOptions) {
    this.conn = new MT5Connection(opts);
  }

  /** Lets a long-lived server (and the verify script) shut the socket down cleanly. */
  async close(): Promise<void> {
    this.conn.close();
  }

  // --------------------------------------------------------------- read methods

  /**
   * USER_ACCOUNT_GET carries the money but not the currency symbol — only
   * CurrencyDigits. The deposit currency lives on the account's GROUP, so this
   * resolves USER_GET -> group -> GROUP_GET.Currency, cached per group.
   */
  async getAccountSummary(login: number): Promise<AccountSummary | null> {
    const res = await this.tryRequest("USER_ACCOUNT_GET", { LOGIN: login });
    if (!res) return null;

    const acc = responseJson<Record_>(res);
    if (!acc) return null;

    return {
      login,
      balance: num(acc, "Balance"),
      equity: num(acc, "Equity"),
      margin: num(acc, "Margin"),
      freeMargin: num(acc, "MarginFree"),
      floatingPnL: num(acc, "Floating"),
      currency: await this.resolveCurrency(login),
    };
  }

  async getOpenPositions(login: number): Promise<Position[]> {
    const rows = await this.readPages("POSITION_GET_PAGE", { LOGIN: login });
    return rows.map((p): Position => {
      // Action 0 = buy, 1 = sell.
      const side: "buy" | "sell" = num(p, "Action") === 1 ? "sell" : "buy";
      return {
        ticket: num(p, "Position", "PositionID", "Ticket"),
        symbol: pick(p, "Symbol") ?? "",
        type: side,
        volume: toLots(p, "VolumeExt", "Volume"),
        openPrice: num(p, "PriceOpen"),
        currentPrice: num(p, "PriceCurrent"),
        profit: num(p, "Profit"),
        stopLoss: priceLevel(p, "PriceSL"),
        takeProfit: priceLevel(p, "PriceTP"),
        // MT5 keeps no server-side trailing-stop distance on a position — it is
        // a client-terminal concept — so this stays undefined by design.
      };
    });
  }

  async getPendingOrders(login: number): Promise<PendingOrder[]> {
    const rows = await this.readPages("ORDER_GET_PAGE", { LOGIN: login });
    // ORDER_GET_PAGE is the live order book, so it is already pending-only.
    // Stop-limit types (6, 7) have no representation in the PendingOrder union
    // and are dropped rather than mislabelled as a plain stop.
    return rows.flatMap((o): PendingOrder[] => {
      const type = PENDING_TYPES[num(o, "Type")];
      if (!type) return [];
      return [{
        ticket: num(o, "Order", "OrderID", "Ticket"),
        symbol: pick(o, "Symbol") ?? "",
        type,
        volume: toLots(o, "VolumeInitialExt", "VolumeInitial"),
        price: num(o, "PriceOrder"),
        stopLoss: priceLevel(o, "PriceSL"),
        takeProfit: priceLevel(o, "PriceTP"),
      }];
    });
  }

  async getTradeHistory(login: number, fromIso: string, toIso_: string): Promise<Deal[]> {
    const from = Math.floor(new Date(fromIso).getTime() / 1000);
    const to = Math.floor(new Date(toIso_).getTime() / 1000);
    if (!Number.isFinite(from) || !Number.isFinite(to)) {
      throw new Error(`getTradeHistory: invalid date range ${fromIso} .. ${toIso_}`);
    }

    const rows = await this.readPages("DEAL_GET_PAGE", { LOGIN: login, FROM: from, TO: to });
    return rows.flatMap((d): Deal[] => {
      // Action 0 = buy, 1 = sell; everything above that is a balance/credit/
      // commission entry, which is not a trade and has no side to report.
      const action = num(d, "Action");
      if (action !== 0 && action !== 1) return [];
      return [{
        ticket: num(d, "Deal", "DealID", "Ticket"),
        symbol: pick(d, "Symbol") ?? "",
        type: action === 1 ? "sell" : "buy",
        volume: toLots(d, "VolumeExt", "Volume"),
        price: num(d, "Price"),
        profit: num(d, "Profit"),
        closedAt: toIso(num(d, "Time")),
      }];
    });
  }

  async getQuote(symbol: string): Promise<Quote | null> {
    // TICK_LAST is the direct last-tick command. It can come back empty for a
    // symbol the manager is not subscribed to, in which case TICK_STAT carries
    // the same bid/ask alongside session statistics.
    const last = await this.tryRequest("TICK_LAST", { SYMBOL: symbol });
    const tick = last ? responseJson<Record_[]>(last)?.[0] : undefined;
    if (tick) return this.toQuote(symbol, tick);

    const stat = await this.tryRequest("TICK_STAT", { SYMBOL: symbol });
    const statTick = stat ? responseJson<Record_[]>(stat)?.[0] : undefined;
    if (statTick) return this.toQuote(symbol, statTick);

    return null;
  }

  /**
   * NOT AVAILABLE on this access server.
   *
   * The MT5 Web API surface here exposes no OHLC/bars command: CHART_GET,
   * CHART_REQUEST, BAR_GET, RATE_GET, TICK_HISTORY and ~50 other candidate
   * spellings were all rejected by the live server, while every real command
   * (SYMBOL_GET, TICK_LAST, DEAL_GET_PAGE, ...) answered. Unknown commands drop
   * the socket, which makes that a reliable negative rather than a guess.
   *
   * This throws instead of returning [] on purpose: an empty array would read
   * as "this symbol has no history", which is false and would quietly corrupt
   * anything downstream that charts or backtests on it.
   */
  async getPriceHistory(symbol: string, timeframe: string, _count: number): Promise<PriceBar[]> {
    throw new MT5UnsupportedError(
      `getPriceHistory(${symbol}, ${timeframe}) is not available: this MT5 access server's Web API ` +
      `exposes no chart/bars command. Price history needs a separate feed — the MT5 Gateway/datafeed ` +
      `API, or the broker's own history service. See scripts/mt5-read-verify.ts for the command sweep.`,
    );
  }

  async getInstrumentDetails(symbol: string): Promise<InstrumentDetails | null> {
    const res = await this.tryRequest("SYMBOL_GET", { SYMBOL: symbol });
    if (!res) return null;

    const s = responseJson<Record_>(res);
    if (!s) return null;

    return {
      symbol: pick(s, "Symbol") ?? symbol,
      digits: num(s, "Digits"),
      contractSize: num(s, "ContractSize"),
      minVolume: toLots(s, "VolumeMinExt", "VolumeMin"),
      maxVolume: toLots(s, "VolumeMaxExt", "VolumeMax"),
    };
  }

  // -------------------------------------------------------------------- helpers

  private toQuote(symbol: string, tick: Record_): Quote {
    return {
      symbol: pick(tick, "Symbol") ?? symbol,
      bid: num(tick, "Bid"),
      ask: num(tick, "Ask"),
      time: toIso(num(tick, "Datetime")),
    };
  }

  /** Runs a command, folding the server's "not found" into a null result. */
  private async tryRequest(cmd: string, params: Record<string, string | number>) {
    try {
      return await this.conn.request(cmd, params);
    } catch (e) {
      if (e instanceof MT5CommandError && e.retcode === RETCODE_NOT_FOUND) return null;
      throw e;
    }
  }

  /**
   * Drains a paginated *_GET_PAGE command. The server caps how much it returns
   * per call, so this walks OFFSET until a short page arrives.
   */
  private async readPages(cmd: string, params: Record<string, string | number>): Promise<Record_[]> {
    const out: Record_[] = [];
    for (let offset = 0; ; offset += PAGE_SIZE) {
      const res = await this.tryRequest(cmd, { ...params, OFFSET: offset, TOTAL: PAGE_SIZE });
      if (!res) break;
      const page = responseJson<Record_[]>(res);
      if (!page || page.length === 0) break;
      out.push(...page);
      if (page.length < PAGE_SIZE) break;
    }
    return out;
  }

  /** The deposit currency is a property of the account's group, not the account. */
  private async resolveCurrency(login: number): Promise<string> {
    const userRes = await this.tryRequest("USER_GET", { LOGIN: login });
    const group = userRes ? pick(responseJson<Record_>(userRes) ?? {}, "Group") : undefined;
    if (!group) return "";

    const cached = this.currencyByGroup.get(group);
    if (cached !== undefined) return cached;

    const groupRes = await this.tryRequest("GROUP_GET", { GROUP: group });
    const currency = groupRes ? pick(responseJson<Record_>(groupRes) ?? {}, "Currency") ?? "" : "";
    this.currencyByGroup.set(group, currency);
    return currency;
  }

  // ---- WRITE operations: still stubbed. These must NOT go live until compliance
  // sign-off. Phase 1 is read-only by design; the gate + idempotency layer is
  // built and tested against the mock, and this adapter stays inert until then. ----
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
