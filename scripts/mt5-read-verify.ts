/**
 * READ-ONLY verification of the real MT5 adapter against the live server.
 *
 * Run: npm run mt5:verify
 *
 * Calls all seven read methods through MT5TradingProvider — the same code path
 * the MCP tools use — and prints both the mapped result and the raw MT5 payload
 * so each field can be compared against the MT5 Administrator terminal.
 *
 * This places no orders and mutates nothing. The accounts are on the LIVE
 * server, so every command here is a read.
 */

import { existsSync } from "node:fs";
import { MT5TradingProvider } from "../src/providers/real/trading.js";
import { MT5Connection, MT5UnsupportedError } from "../src/providers/real/mt5/connection.js";

if (existsSync(".env")) process.loadEnvFile(".env");

function required(key: string): string {
  const v = process.env[key];
  if (!v) throw new Error(`missing required env var ${key} (set it in .env)`);
  return v;
}

const LOGIN = Number(required("MT5_TEST_LOGIN"));
// The test account is flat, so market-data checks need a symbol that trades.
const SYMBOL = process.env.MT5_TEST_SYMBOL || "EURUSD";

const mt5Options = {
  baseUrl: required("MT5_BASE_URL"),
  login: required("MT5_MANAGER_LOGIN"),
  password: required("MT5_MANAGER_PASSWORD"),
  tlsMode: (process.env.MT5_TLS || "auto") as "auto" | "true" | "false",
  tlsInsecure: process.env.MT5_TLS_INSECURE === "true",
  cryptMethod: process.env.MT5_CRYPT_METHOD || "NONE",
};

const provider = new MT5TradingProvider(mt5Options);
// A second, independent connection used only to echo the untouched MT5 payload
// next to each mapped result, so the mapping can be audited field by field.
const raw = new MT5Connection({ ...mt5Options, onEvent: () => {} });

let passed = 0;
let failed = 0;

function header(n: number, title: string, detail: string) {
  console.log("");
  console.log("=".repeat(78));
  console.log(`[${n}/7] ${title}`);
  console.log(`      ${detail}`);
  console.log("=".repeat(78));
}

async function check(n: number, title: string, detail: string, run: () => Promise<unknown>, rawDump?: () => Promise<void>) {
  header(n, title, detail);
  try {
    const result = await run();
    console.log("MAPPED RESULT:");
    console.log(JSON.stringify(result, null, 2));
    if (rawDump) {
      console.log("");
      console.log("RAW MT5 PAYLOAD (compare against the Administrator terminal):");
      await rawDump();
    }
    console.log("");
    console.log(`  -> OK`);
    passed++;
  } catch (e) {
    const unsupported = e instanceof MT5UnsupportedError;
    console.log(`${unsupported ? "UNSUPPORTED BY SERVER" : "ERROR"}:`);
    console.log(`  ${e instanceof Error ? e.message : String(e)}`);
    console.log("");
    console.log(`  -> ${unsupported ? "NOT AVAILABLE (see note at end)" : "FAILED"}`);
    failed++;
  }
}

async function dump(cmd: string, params: Record<string, string | number>) {
  try {
    const res = await raw.request(cmd, params);
    console.log(`  ${res.rawFields}`);
    console.log(res.rawJson ? res.rawJson.replace(/^/gm, "  ") : "  (no JSON payload)");
  } catch (e) {
    console.log(`  (raw dump failed: ${e instanceof Error ? e.message : String(e)})`);
  }
}

console.log("################################################################");
console.log("#  MT5 REAL ADAPTER — READ-ONLY VERIFICATION (live server)     #");
console.log("################################################################");
console.log(`  endpoint    : ${mt5Options.baseUrl}`);
console.log(`  manager     : ${mt5Options.login}`);
console.log(`  test login  : ${LOGIN}`);
console.log(`  test symbol : ${SYMBOL}`);
console.log(`  provider    : MT5TradingProvider (TRADING_PROVIDER=${process.env.TRADING_PROVIDER ?? "unset"})`);

const now = new Date();
const monthAgo = new Date(now.getTime() - 30 * 86400_000);

await check(1, "getAccountSummary", `login ${LOGIN}  ->  USER_ACCOUNT_GET + USER_GET + GROUP_GET`,
  () => provider.getAccountSummary(LOGIN),
  () => dump("USER_ACCOUNT_GET", { LOGIN }));

await check(2, "getOpenPositions", `login ${LOGIN}  ->  POSITION_GET_PAGE`,
  () => provider.getOpenPositions(LOGIN),
  () => dump("POSITION_GET_TOTAL", { LOGIN }));

await check(3, "getPendingOrders", `login ${LOGIN}  ->  ORDER_GET_PAGE`,
  () => provider.getPendingOrders(LOGIN),
  () => dump("ORDER_GET_TOTAL", { LOGIN }));

await check(4, "getTradeHistory", `login ${LOGIN}  ${monthAgo.toISOString()} .. ${now.toISOString()}  ->  DEAL_GET_PAGE`,
  () => provider.getTradeHistory(LOGIN, monthAgo.toISOString(), now.toISOString()),
  () => dump("DEAL_GET_TOTAL", {
    LOGIN,
    FROM: Math.floor(monthAgo.getTime() / 1000),
    TO: Math.floor(now.getTime() / 1000),
  }));

await check(5, "getQuote", `${SYMBOL}  ->  TICK_LAST (fallback TICK_STAT)`,
  () => provider.getQuote(SYMBOL),
  () => dump("TICK_LAST", { SYMBOL }));

await check(6, "getPriceHistory", `${SYMBOL} D1 x5  ->  no chart command on this server`,
  () => provider.getPriceHistory(SYMBOL, "D1", 5));

await check(7, "getInstrumentDetails", `${SYMBOL}  ->  SYMBOL_GET`,
  () => provider.getInstrumentDetails(SYMBOL),
  async () => {
    const res = await raw.request("SYMBOL_GET", { SYMBOL });
    const s = JSON.parse(res.rawJson ?? "{}") as Record<string, string>;
    // The full symbol record is ~4 KB; show only the fields that are mapped,
    // plus the raw volume units they were converted from.
    for (const k of ["Symbol", "Digits", "Point", "ContractSize", "VolumeMin", "VolumeMinExt", "VolumeMax", "VolumeMaxExt", "VolumeStep"]) {
      console.log(`  ${k.padEnd(16)} = ${s[k]}`);
    }
  });

console.log("");
console.log("################################################################");
console.log(`#  ${passed}/7 read methods returned live data, ${failed} did not`);
console.log("################################################################");

if (failed > 0) {
  console.log("");
  console.log("NOTE on getPriceHistory: this access server's Web API exposes no OHLC/bars");
  console.log("command. CHART_GET, CHART_REQUEST, BAR_GET, RATE_GET, TICK_HISTORY and ~50");
  console.log("other spellings were all rejected, while every real command answered — an");
  console.log("unknown command drops the socket, which makes that a reliable negative.");
  console.log("Price history needs a separate feed (MT5 Gateway/datafeed API or the");
  console.log("broker's history service). The method throws rather than returning [] so it");
  console.log("can never be mistaken for 'this symbol has no history'.");
}

await provider.close();
raw.close();
