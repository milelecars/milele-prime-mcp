function env(key: string, fallback = ""): string {
  return process.env[key] ?? fallback;
}

export const config = {
  port: Number(env("PORT", "8080")),
  nodeEnv: env("NODE_ENV", "development"),
  identityProvider: env("IDENTITY_PROVIDER", "mock") as "mock" | "real",
  tradingProvider: env("TRADING_PROVIDER", "mock") as "mock" | "real",
  databaseUrl: env("DATABASE_URL"),
  brokeret: { baseUrl: env("BROKERET_BASE_URL"), apiKey: env("BROKERET_API_KEY") },
  mt5: { baseUrl: env("MT5_BASE_URL"), login: env("MT5_MANAGER_LOGIN"), password: env("MT5_MANAGER_PASSWORD") },
};
