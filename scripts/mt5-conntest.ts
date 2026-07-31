/**
 * Standalone MT5 Web API connectivity probe. READ-ONLY.
 *
 * Run: npm run mt5:test
 *
 * This proved the connection end-to-end before any of it was wired into the
 * adapter. The protocol itself now lives in src/providers/real/mt5/ — this
 * script drives that shared implementation rather than carrying its own copy,
 * so what the probe verifies is exactly what the adapter runs in production.
 *
 * ---------------------------------------------------------------------------
 * PROTOCOL NOTE (this surprised us, so it is written down):
 *
 * The MT5 "Web API" is NOT HTTP/REST despite the name and the :443 port. It is
 * a raw TCP socket protocol, and THE SESSION IS THE SOCKET — no cookie, no
 * bearer token. Framing and the challenge-response handshake are documented in
 * src/providers/real/mt5/protocol.ts.
 * ---------------------------------------------------------------------------
 */

import { existsSync } from "node:fs";
import { MT5Connection } from "../src/providers/real/mt5/connection.js";

if (existsSync(".env")) process.loadEnvFile(".env");

function required(key: string): string {
  const v = process.env[key];
  if (!v) throw new Error(`missing required env var ${key} (set it in .env)`);
  return v;
}
const optional = (key: string, fallback: string) => process.env[key] || fallback;

const BASE_URL = required("MT5_BASE_URL");
const MANAGER_LOGIN = required("MT5_MANAGER_LOGIN");
const MANAGER_PASSWORD = required("MT5_MANAGER_PASSWORD");
// Optional on purpose: stages 1 and 2 are the real connectivity proof, so the
// probe stays useful before a test login has been handed over.
const TEST_LOGIN = process.env.MT5_TEST_LOGIN || "";

const TLS_MODE = optional("MT5_TLS", "auto").toLowerCase() as "auto" | "true" | "false";
const TLS_INSECURE = optional("MT5_TLS_INSECURE", "false").toLowerCase() === "true";
const CRYPT_METHOD = optional("MT5_CRYPT_METHOD", "NONE").toUpperCase();
const WEBAPI_VERSION = optional("MT5_WEBAPI_VERSION", "3211");
const WEBAPI_AGENT = optional("MT5_WEBAPI_AGENT", "MileleMCP");

function describe(e: unknown): string {
  if (e instanceof Error) {
    const code = (e as NodeJS.ErrnoException).code;
    return `${e.name}: ${e.message}${code ? ` [${code}]` : ""}`;
  }
  return String(e);
}

async function main() {
  console.log("=== MT5 Web API connectivity probe (read-only) ===");
  console.log(`  endpoint       : ${BASE_URL}`);
  console.log(`  manager login  : ${MANAGER_LOGIN}`);
  console.log(`  test login     : ${TEST_LOGIN || "(MT5_TEST_LOGIN unset — stage 3 will be skipped)"}`);
  console.log(`  webapi version : ${WEBAPI_VERSION}   agent: ${WEBAPI_AGENT}`);
  console.log(`  crypt method   : ${CRYPT_METHOD}`);
  console.log(`  tls mode       : ${TLS_MODE}${TLS_INSECURE ? "  (cert validation DISABLED via MT5_TLS_INSECURE)" : "  (cert validation enabled)"}`);
  console.log("");

  // Which stage we reached, so a thrown error can be attributed precisely.
  let transportOk = false;

  const conn = new MT5Connection({
    baseUrl: BASE_URL,
    login: MANAGER_LOGIN,
    password: MANAGER_PASSWORD,
    tlsMode: TLS_MODE,
    tlsInsecure: TLS_INSECURE,
    cryptMethod: CRYPT_METHOD,
    webapiVersion: WEBAPI_VERSION,
    webapiAgent: WEBAPI_AGENT,
    // Nothing should be retried under the probe: a first-attempt failure is the
    // finding, and backoff would only blur which stage broke.
    maxReconnectAttempts: 1,
    healthCheckIntervalMs: 0,
    onEvent: (event, detail) => {
      if (event === "transport") {
        transportOk = true;
        console.log(`STAGE 1 TCP/TLS ok  (${detail})`);
      } else if (event === "challenge") {
        console.log(`      ${detail}`);
      } else if (event === "authenticated") {
        console.log("STAGE 2 auth ok (session established)");
        console.log(`      ${detail}`);
        console.log("      mutual-auth    : verified (server proved knowledge of the password)");
      }
    },
  });

  // --- Stages 1 + 2: transport, MT5 framing, challenge-response auth --------
  try {
    await conn.connect();
    console.log("");
  } catch (e) {
    console.error("");
    console.error(transportOk
      ? "FAILED at stage 2: auth (challenge-response)"
      : "FAILED at stage 1: TCP/TLS + MT5 handshake");
    console.error(`  raw error -> ${describe(e)}`);
    conn.close();
    process.exitCode = 1;
    return;
  }

  try {
    // --- Stage 3: one read call ------------------------------------------
    if (!TEST_LOGIN) {
      console.log("STAGE 3 read SKIPPED — MT5_TEST_LOGIN is not set in .env");
      console.log("      Set it to a read-only test account and re-run to exercise USER_ACCOUNT_GET.");
      console.log("");
      console.log(`=== STAGES 1-2 PASSED (transport: ${conn.activeTransport}); stage 3 not attempted ===`);
      return;
    }

    let res;
    try {
      res = await conn.request("USER_ACCOUNT_GET", { LOGIN: TEST_LOGIN });
    } catch (e) {
      console.error(`FAILED at stage 3: read (USER_ACCOUNT_GET for login ${TEST_LOGIN})`);
      console.error(`  raw error -> ${describe(e)}`);
      process.exitCode = 1;
      return;
    }

    console.log("STAGE 3 read ok (account info received)");
    console.log("");
    console.log("--- raw response fields ---");
    console.log(res.rawFields);
    console.log("");
    console.log("--- raw response body ---");
    console.log(res.rawJson ?? "(no JSON payload)");
    console.log("");
    console.log(`=== ALL STAGES PASSED (transport: ${conn.activeTransport}) ===`);
  } finally {
    conn.close();
  }
}

main().catch((e) => {
  console.error("");
  console.error("FAILED: unexpected error outside the staged probe");
  console.error(`  raw error -> ${describe(e)}`);
  if (e instanceof Error && e.stack) console.error(e.stack);
  process.exitCode = 1;
});
