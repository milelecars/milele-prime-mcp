import type { IdentityProvider } from "../providers/interfaces/identity.js";
import { AuthGate, AuthError } from "./gate.js";
import { tokenStore, type Scope } from "./tokens.js";
import { audit, auditForClient, type AuditEntry } from "../middleware/audit.js";

// ============================================================================
// CONNECT FLOW — the CRM "Connect AI Assistant" service.
//
// This is the real replacement for the old /dev/connect stub. It mints the
// scoped opaque token IN THIS SERVER. Brokeret (via IdentityProvider) is
// consulted ONLY to (a) authenticate the client and (b) confirm ownership +
// account status. Token issuance never depends on Brokeret beyond those checks.
//
// Pure service layer: no Express here, so every rule below is unit-testable.
// The HTTP edges live in src/routes/connect.ts.
// ============================================================================

export interface ConnectDeps {
  identity: IdentityProvider;
  gate: AuthGate;
  // Public origin the MCP endpoint is reachable at (e.g. https://app/…). The
  // initiate response hands the caller `${mcpBaseUrl}/mcp` to paste into Claude.
  mcpBaseUrl: string;
}

// A discriminated result the route layer maps to an HTTP status. `status` is the
// HTTP code; `error` is the stable machine code (also what we audit).
export type ServiceResult<T> =
  | { ok: true; status: number; data: T }
  | { ok: false; status: number; error: string };

// The connection details a client pastes into Claude. The token is the ONLY
// secret handed out — no MT5 login, no internal IDs.
export interface ConnectionDetails {
  mcpUrl: string;
  token: string;
  tokenType: "Bearer";
  authorizationHeader: string; // ready-to-paste "Bearer mp_…"
  scope: Scope;
  instructions: string;
}

// One client-safe row of the activity trail. Deliberately omits the MT5 login
// and any internal IDs — the caller already knows it's their own account.
export interface ActivityEntry {
  ts: string;
  action: string;          // the tool / connect action that ran
  status: "ok" | "denied" | "error";
  detail?: string;
  params?: unknown;        // the (already redaction-safe) args that were audited
}

const VALID_SCOPES: Scope[] = ["read", "read_write"];

// Show only a token's prefix in logs/audit so the secret is never persisted in
// the audit trail or echoed back in a revoke response.
function tokenHint(token: string): string {
  if (!token) return "(empty)";
  return token.length <= 8 ? "mp_…" : `${token.slice(0, 7)}…`;
}

export class ConnectService {
  constructor(private deps: ConnectDeps) {}

  // ---- POST /connect/initiate ----
  // Authenticate the client, confirm they own a live + KYC-approved login, then
  // mint a token bound to {clientId, login, scope}. The login is ALWAYS resolved
  // from the ownership record — never from caller input — and the response never
  // discloses it.
  async initiate(input: {
    clientId: unknown;
    password: unknown;
    scope?: unknown;
  }): Promise<ServiceResult<ConnectionDetails>> {
    const clientId = typeof input.clientId === "string" ? input.clientId : "";
    const password = typeof input.password === "string" ? input.password : "";

    // Default scope is "read" (the safer default). Anything other than the two
    // known scopes is rejected rather than silently coerced.
    let scope: Scope = "read";
    if (input.scope !== undefined) {
      if (typeof input.scope !== "string" || !VALID_SCOPES.includes(input.scope as Scope)) {
        return this.denied(clientId, null, "connect_initiate", { clientId, scope: input.scope }, "invalid_scope", 400);
      }
      scope = input.scope as Scope;
    }

    if (!clientId || !password) {
      return this.denied(clientId, null, "connect_initiate", { clientId }, "invalid_request", 400);
    }

    // 1. Authenticate the client (Brokeret validates; we still mint the token).
    const identity = await this.deps.identity.validateClientCredentials(clientId, password);
    if (!identity) {
      // Never audit the password — only the claimed clientId and scope.
      return this.denied(clientId, null, "connect_initiate", { clientId, scope }, "invalid_credentials", 401);
    }

    // 2. Resolve the login from the OWNERSHIP record — never from the body.
    const ownership = await this.deps.identity.getOwnership(identity.clientId);
    if (!ownership || ownership.logins.length === 0) {
      return this.denied(identity.clientId, null, "connect_initiate", { clientId: identity.clientId, scope }, "account_not_owned", 403);
    }
    const login = ownership.logins[0];

    // 3. Account must be live + KYC-approved.
    const status = await this.deps.identity.getAccountStatus(login);
    if (!status || status.kyc !== "approved" || status.state !== "live") {
      return this.denied(identity.clientId, login, "connect_initiate", { clientId: identity.clientId, scope }, "account_not_live", 403);
    }

    // 4. Mint the scoped token bound to {clientId, login, scope}.
    const rec = await tokenStore.issue(identity.clientId, login, scope);
    audit({ clientId: identity.clientId, login, tool: "connect_initiate", args: { scope }, status: "ok" });

    const mcpUrl = `${this.deps.mcpBaseUrl.replace(/\/$/, "")}/mcp`;
    return {
      ok: true,
      status: 201,
      data: {
        mcpUrl,
        token: rec.token,
        tokenType: "Bearer",
        authorizationHeader: `Bearer ${rec.token}`,
        scope: rec.scope,
        instructions:
          "Add a custom MCP connector in Claude pointing at mcpUrl, and set the " +
          "Authorization header to authorizationHeader. The token is the only " +
          "secret — anyone holding it can act as your AI assistant within its scope.",
      },
    };
  }

  // ---- POST /connect/revoke ----
  // Instant revocation via the token store — the reason we chose opaque tokens.
  // Audited under the token's own identity when resolvable.
  async revoke(input: { token: unknown }): Promise<ServiceResult<{ revoked: boolean }>> {
    const token = typeof input.token === "string" ? input.token : "";
    if (!token) {
      return { ok: false, status: 400, error: "invalid_request" };
    }

    // Capture identity BEFORE revoking so the audit row is attributable. A
    // garbage/already-revoked token won't validate; we still record the attempt.
    const rec = await tokenStore.validate(token);
    const revoked = await tokenStore.revoke(token);

    audit({
      clientId: rec?.clientId ?? null,
      login: rec?.login ?? null,
      tool: "connect_revoke",
      args: { token: tokenHint(token) },
      status: revoked ? "ok" : "denied",
      detail: revoked ? undefined : "token_not_found",
    });

    // Idempotent + non-enumerating: a missing token isn't a hard error, it just
    // didn't revoke anything. We don't reveal whether the token ever existed.
    return { ok: true, status: 200, data: { revoked } };
  }

  // ---- GET /connect/activity ----
  // Authn by bearer token. Returns ONLY the caller's own audit trail, scoped to
  // their {clientId, login}. A token can never see another client's activity.
  async activity(token: string): Promise<ServiceResult<{ activity: ActivityEntry[] }>> {
    let ctx;
    try {
      ctx = await this.deps.gate.resolve(token);
    } catch (e) {
      if (e instanceof AuthError) return { ok: false, status: 401, error: e.code };
      throw e;
    }

    const entries = await auditForClient(ctx.clientId, ctx.login);
    return {
      ok: true,
      status: 200,
      data: { activity: entries.map(toActivityEntry) },
    };
  }

  // Audit a denial and return the matching error result in one step, so no
  // initiate rejection path can forget to write the audit row.
  private denied(
    clientId: string,
    login: number | null,
    tool: string,
    args: unknown,
    code: string,
    status: number,
  ): ServiceResult<never> {
    audit({ clientId: clientId || null, login, tool, args, status: "denied", detail: code });
    return { ok: false, status, error: code };
  }
}

// Strip the raw login + internal id off an audit row before it leaves the
// server. The caller sees what their AI did, not the underlying MT5 number.
function toActivityEntry(e: AuditEntry): ActivityEntry {
  return { ts: e.ts, action: e.tool, status: e.status, detail: e.detail, params: e.args };
}
