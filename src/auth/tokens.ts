import { randomBytes } from "node:crypto";
import { pool } from "../db/pool.js";

export type Scope = "read" | "read_write";

export interface TokenRecord {
  token: string;
  clientId: string;
  login: number;   // the single MT5 login this token may access
  scope: Scope;
  createdAt: string;
  revoked: boolean;
}

// Maps an ai_tokens row to the camelCase TokenRecord the app uses.
function rowToRecord(row: {
  token: string; client_id: string; login: string | number;
  scope: Scope; created_at: Date | string; revoked: boolean;
}): TokenRecord {
  return {
    token: row.token,
    clientId: row.client_id,
    login: Number(row.login), // BIGINT comes back as string from pg
    scope: row.scope,
    createdAt: new Date(row.created_at).toISOString(),
    revoked: row.revoked,
  };
}

// Postgres-backed token store (ai_tokens table). Same public surface as the
// original in-memory version — issue/validate/revoke — but the methods are now
// async because they hit the DB. When DATABASE_URL is unset (tests, local
// scaffold) it transparently falls back to an in-memory Map.
export class TokenStore {
  private mem = new Map<string, TokenRecord>();

  async issue(clientId: string, login: number, scope: Scope = "read"): Promise<TokenRecord> {
    const token = "mp_" + randomBytes(24).toString("hex");
    if (!pool) {
      const rec: TokenRecord = {
        token, clientId, login, scope,
        createdAt: new Date().toISOString(), revoked: false,
      };
      this.mem.set(token, rec);
      return rec;
    }
    const { rows } = await pool.query(
      `INSERT INTO ai_tokens (token, client_id, login, scope)
       VALUES ($1, $2, $3, $4)
       RETURNING token, client_id, login, scope, created_at, revoked`,
      [token, clientId, login, scope],
    );
    return rowToRecord(rows[0]);
  }

  // Returns the record only if the token exists and is not revoked.
  async validate(token: string): Promise<TokenRecord | null> {
    if (!pool) {
      const rec = this.mem.get(token);
      if (!rec || rec.revoked) return null;
      return rec;
    }
    const { rows } = await pool.query(
      `SELECT token, client_id, login, scope, created_at, revoked
       FROM ai_tokens
       WHERE token = $1 AND revoked = false`,
      [token],
    );
    return rows[0] ? rowToRecord(rows[0]) : null;
  }

  // Instant revocation — the reason we chose opaque tokens over JWTs.
  // Sets revoked = true and revoked_at = now(); returns false if no such token.
  async revoke(token: string): Promise<boolean> {
    if (!pool) {
      const rec = this.mem.get(token);
      if (!rec) return false;
      rec.revoked = true;
      return true;
    }
    const { rowCount } = await pool.query(
      `UPDATE ai_tokens
       SET revoked = true, revoked_at = now()
       WHERE token = $1`,
      [token],
    );
    return (rowCount ?? 0) > 0;
  }
}

export const tokenStore = new TokenStore();
