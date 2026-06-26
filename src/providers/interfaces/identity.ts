// The identity / authorization layer. Brokeret implements this for real;
// the mock implements it for now. NOTHING in the server talks to Brokeret
// directly — everything goes through this interface, so swapping mock -> real
// is a one-line change in the factory.

export type KycStatus = "approved" | "pending" | "rejected" | "under_review";
export type AccountState = "live" | "suspended" | "closed";

export interface AccountOwnership {
  clientId: string;
  // MT5 login(s) this client owns. The server NEVER trusts a login supplied
  // by the AI; it only ever acts on logins returned here.
  logins: number[];
}

export interface AccountStatus {
  login: number;
  kyc: KycStatus;
  state: AccountState;
  baseCurrency: string;
}

export interface IdentityProvider {
  // Map a CRM client -> their MT5 login(s). (Brokeret item 3)
  getOwnership(clientId: string): Promise<AccountOwnership | null>;

  // Per-login KYC + account state. (Brokeret item 4)
  getAccountStatus(login: number): Promise<AccountStatus | null>;
}
