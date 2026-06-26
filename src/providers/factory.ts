import type { IdentityProvider } from "./interfaces/identity.js";
import type { TradingDataProvider } from "./interfaces/trading.js";
import { MockIdentityProvider } from "./mock/identity.js";
import { MockTradingProvider } from "./mock/trading.js";
import { BrokeretIdentityProvider } from "./real/identity.js";
import { MT5TradingProvider } from "./real/trading.js";
import { config } from "../config/env.js";

// THE SWAP POINT. Flip IDENTITY_PROVIDER / TRADING_PROVIDER in .env from
// "mock" to "real" when credentials land. Nothing else in the codebase changes.
export function makeIdentityProvider(): IdentityProvider {
  if (config.identityProvider === "real") {
    return new BrokeretIdentityProvider(config.brokeret.baseUrl, config.brokeret.apiKey);
  }
  return new MockIdentityProvider();
}

export function makeTradingProvider(): TradingDataProvider {
  if (config.tradingProvider === "real") {
    return new MT5TradingProvider(config.mt5.baseUrl, config.mt5.login, config.mt5.password);
  }
  return new MockTradingProvider();
}
