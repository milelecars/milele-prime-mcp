import { existsSync } from "node:fs";

// Load .env for LOCAL runs so `cp .env.example .env && npm run dev` behaves as
// documented. On Railway there is no .env file — the platform injects real env
// vars — so this is a no-op there and never overrides what is already set.
if (existsSync(".env")) process.loadEnvFile(".env");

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
  mt5: {
    baseUrl: env("MT5_BASE_URL"),
    login: env("MT5_MANAGER_LOGIN"),
    password: env("MT5_MANAGER_PASSWORD"),
    // Transport knobs. MT5 WebAPI is a raw socket; "auto" tries plain TCP then
    // TLS, which is what the live access server needs (it speaks plain TCP).
    tlsMode: env("MT5_TLS", "auto") as "auto" | "true" | "false",
    tlsInsecure: env("MT5_TLS_INSECURE", "false") === "true",
    webapiVersion: env("MT5_WEBAPI_VERSION", "3211"),
    webapiAgent: env("MT5_WEBAPI_AGENT", "MileleMCP"),
    cryptMethod: env("MT5_CRYPT_METHOD", "NONE"),
    timeoutMs: Number(env("MT5_TIMEOUT_MS", "15000")),
  },
};
