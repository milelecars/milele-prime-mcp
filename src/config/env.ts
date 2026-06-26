function env(key: string, fallback = ""): string {
  return process.env[key] ?? fallback;
}

const port = Number(env("PORT", "8080"));

export const config = {
  port,
  nodeEnv: env("NODE_ENV", "development"),
  // Public origin the MCP endpoint is reachable at — handed to clients in the
  // /connect/initiate response so they paste a working /mcp URL into Claude.
  // Set PUBLIC_BASE_URL on Railway; locally it defaults to the listen address.
  publicUrl: env("PUBLIC_BASE_URL", `http://localhost:${port}`),
  identityProvider: env("IDENTITY_PROVIDER", "mock") as "mock" | "real",
  tradingProvider: env("TRADING_PROVIDER", "mock") as "mock" | "real",
  databaseUrl: env("DATABASE_URL"),
  brokeret: { baseUrl: env("BROKERET_BASE_URL"), apiKey: env("BROKERET_API_KEY") },
  mt5: { baseUrl: env("MT5_BASE_URL"), login: env("MT5_MANAGER_LOGIN"), password: env("MT5_MANAGER_PASSWORD") },
};
