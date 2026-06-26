import type { IdentityProvider, AccountOwnership, AccountStatus } from "../interfaces/identity.js";

// REAL Brokeret adapter. Stubbed today; fill the fetch calls when the API docs
// and sandbox credentials land. Signatures already match the interface, so the
// server doesn't change — only the bodies below.
export class BrokeretIdentityProvider implements IdentityProvider {
  constructor(private baseUrl: string, private apiKey: string) {}

  async getOwnership(clientId: string): Promise<AccountOwnership | null> {
    // TODO: GET {baseUrl}/clients/{clientId}/accounts  -> map to AccountOwnership
    throw new Error("BrokeretIdentityProvider.getOwnership not wired yet");
  }

  async getAccountStatus(login: number): Promise<AccountStatus | null> {
    // TODO: GET {baseUrl}/accounts/{login}/status  -> map to AccountStatus
    throw new Error("BrokeretIdentityProvider.getAccountStatus not wired yet");
  }
}
