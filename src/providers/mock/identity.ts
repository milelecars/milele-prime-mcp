import type {
  IdentityProvider, AccountOwnership, AccountStatus, ClientIdentity,
} from "../interfaces/identity.js";

// Owner-testing escape hatch. With IDENTITY_PROVIDER=mock and
// TRADING_PROVIDER=real, a token resolves to a MOCK login (50001) that does not
// exist on the real MT5 server, so every read would come back empty. Setting
// MOCK_OWNER_LOGIN to a real MT5 login repoints client_A at it so live reads
// can be exercised end to end through the deployed product.
//
// Unset by default: the fixtures below are what the isolation suite asserts on,
// and this must never silently change them in tests or in a normal mock run.
const ownerOverride = Number(process.env.MOCK_OWNER_LOGIN);
const CLIENT_A_LOGIN = Number.isFinite(ownerOverride) && ownerOverride > 0 ? ownerOverride : 50001;

// Two clients, distinct logins. This is the fixture the cross-account
// isolation test relies on: client_A owns 50001, client_B owns 50002.
const OWNERSHIP: Record<string, AccountOwnership> = {
  client_A: { clientId: "client_A", logins: [CLIENT_A_LOGIN] },
  client_B: { clientId: "client_B", logins: [50002] },
  // A client whose account is not yet live, to exercise the status gate.
  client_C: { clientId: "client_C", logins: [50003] },
};

// Mock portal passwords. Stands in for Brokeret's "authenticate the client"
// call — the real adapter will verify against Brokeret instead. These are
// fixtures only and never leave the server (the password is never minted into,
// returned with, or audited alongside a token).
const CREDENTIALS: Record<string, string> = {
  client_A: "portal-pw-A",
  client_B: "portal-pw-B",
  client_C: "portal-pw-C",
};

const STATUS: Record<number, AccountStatus> = {
  [CLIENT_A_LOGIN]: { login: CLIENT_A_LOGIN, kyc: "approved", state: "live", baseCurrency: "USD" },
  50002: { login: 50002, kyc: "approved", state: "live", baseCurrency: "USD" },
  50003: { login: 50003, kyc: "pending", state: "suspended", baseCurrency: "USD" },
};

export class MockIdentityProvider implements IdentityProvider {
  async validateClientCredentials(clientId: string, password: string): Promise<ClientIdentity | null> {
    const expected = CREDENTIALS[clientId];
    // Constant-ish comparison is unnecessary for the mock; the real adapter
    // delegates to Brokeret. A missing client or wrong password both fail.
    if (expected === undefined || expected !== password) return null;
    return { clientId };
  }

  async getOwnership(clientId: string): Promise<AccountOwnership | null> {
    return OWNERSHIP[clientId] ?? null;
  }
  async getAccountStatus(login: number): Promise<AccountStatus | null> {
    return STATUS[login] ?? null;
  }
}
