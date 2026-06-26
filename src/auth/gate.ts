import type { IdentityProvider } from "../providers/interfaces/identity.js";
import { tokenStore, type Scope } from "./tokens.js";

export interface AuthContext {
  clientId: string;
  login: number;   // the ONLY login this request may touch
  scope: Scope;
}

export class AuthError extends Error {
  constructor(public code: "invalid_token" | "account_not_owned" | "account_not_live" | "forbidden_scope", msg: string) {
    super(msg);
  }
}

// THE GATE. Every tool call passes through resolve() before any trading data is
// read. It answers exactly one question: "which single login may this request
// touch?" — resolved entirely from the token + CRM, never from AI input.
export class AuthGate {
  constructor(private identity: IdentityProvider) {}

  async resolve(token: string): Promise<AuthContext> {
    // 1. Token must exist and not be revoked.
    const rec = await tokenStore.validate(token);
    if (!rec) throw new AuthError("invalid_token", "Token is missing, expired, or revoked.");

    // 2. The login bound to the token must actually be owned by that client
    //    according to the CRM (defense in depth — token AND CRM must agree).
    const ownership = await this.identity.getOwnership(rec.clientId);
    if (!ownership || !ownership.logins.includes(rec.login)) {
      throw new AuthError("account_not_owned", "Token login is not owned by this client.");
    }

    // 3. The account must be KYC-approved and live.
    const status = await this.identity.getAccountStatus(rec.login);
    if (!status || status.kyc !== "approved" || status.state !== "live") {
      throw new AuthError("account_not_live", "Account is not approved/live.");
    }

    return { clientId: rec.clientId, login: rec.login, scope: rec.scope };
  }

  // Phase 2/3 will call this before any write tool; phase-1 tools are all reads.
  requireScope(ctx: AuthContext, needed: Scope): void {
    if (needed === "read_write" && ctx.scope !== "read_write") {
      throw new AuthError("forbidden_scope", "Token is read-only.");
    }
  }
}
