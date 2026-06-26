import type {
  IdentityProvider, AccountOwnership, AccountStatus,
} from "../interfaces/identity.js";

// Two clients, distinct logins. This is the fixture the cross-account
// isolation test relies on: client_A owns 50001, client_B owns 50002.
const OWNERSHIP: Record<string, AccountOwnership> = {
  client_A: { clientId: "client_A", logins: [50001] },
  client_B: { clientId: "client_B", logins: [50002] },
  // A client whose account is not yet live, to exercise the status gate.
  client_C: { clientId: "client_C", logins: [50003] },
};

const STATUS: Record<number, AccountStatus> = {
  50001: { login: 50001, kyc: "approved", state: "live", baseCurrency: "USD" },
  50002: { login: 50002, kyc: "approved", state: "live", baseCurrency: "USD" },
  50003: { login: 50003, kyc: "pending", state: "suspended", baseCurrency: "USD" },
};

export class MockIdentityProvider implements IdentityProvider {
  async getOwnership(clientId: string): Promise<AccountOwnership | null> {
    return OWNERSHIP[clientId] ?? null;
  }
  async getAccountStatus(login: number): Promise<AccountStatus | null> {
    return STATUS[login] ?? null;
  }
}
