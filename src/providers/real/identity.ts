import type { IdentityProvider, AccountOwnership, AccountStatus, ClientIdentity } from "../interfaces/identity.js";

// REAL Brokeret adapter. Stubbed today; fill the fetch calls when the API docs
// and sandbox credentials land. Signatures already match the interface, so the
// server doesn't change — only the bodies below.
export class BrokeretIdentityProvider implements IdentityProvider {
  constructor(private baseUrl: string, private apiKey: string) {}

  async validateClientCredentials(clientId: string, password: string): Promise<ClientIdentity | null> {
    // TODO: POST {baseUrl}/auth/validate {clientId, password} -> ClientIdentity | null.
    // Brokeret ONLY authenticates the client here; the scoped token is still
    // minted in this server, so issuance never depends on Brokeret uptime
    // beyond this single check.
    throw new Error("BrokeretIdentityProvider.validateClientCredentials not wired yet");
  }

  async getOwnership(clientId: string): Promise<AccountOwnership | null> {
    // TODO: GET {baseUrl}/clients/{clientId}/accounts  -> map to AccountOwnership
    throw new Error("BrokeretIdentityProvider.getOwnership not wired yet");
  }

  async getAccountStatus(login: number): Promise<AccountStatus | null> {
    // TODO: GET {baseUrl}/accounts/{login}/status  -> map to AccountStatus
    throw new Error("BrokeretIdentityProvider.getAccountStatus not wired yet");
  }
}
