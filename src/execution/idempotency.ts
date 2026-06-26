import { pool } from "../db/pool.js";

// Idempotency store for order-submitting operations, using CLAIM-BEFORE-EXECUTE.
//
// A client attaches an idempotency key to a write call. Before the provider call
// runs, the key is atomically CLAIMED in a 'pending' state; only the caller that
// wins the claim executes the order. The winner then marks the row 'completed'
// with the result. A loser (or any later replay) returns the winner's stored
// result instead of booking a second order. This closes the race window the
// earlier get→execute→store version had under true concurrency.
//
// Backed by the idempotency_keys table (002_idempotency.sql + 003 adds the
// state column). When DATABASE_URL is unset (tests, local scaffold) it falls
// back to an in-memory Map — the same pattern as the token store and audit log.
export type IdempotencyStatus = "pending" | "completed";

export interface IdempotencyRecord {
  key: string;
  clientId: string;
  login: number | null;
  tool: string;
  status: IdempotencyStatus;
  result: unknown;          // null while pending; the original OrderResult once completed
  createdAt: string;
  completedAt?: string;
}

function rowToRecord(row: {
  key: string; client_id: string; login: string | number | null;
  tool: string; status: IdempotencyStatus; result: unknown;
  created_at: Date | string; completed_at: Date | string | null;
}): IdempotencyRecord {
  return {
    key: row.key,
    clientId: row.client_id,
    login: row.login === null ? null : Number(row.login),
    tool: row.tool,
    status: row.status,
    result: row.result,
    createdAt: new Date(row.created_at).toISOString(),
    completedAt: row.completed_at ? new Date(row.completed_at).toISOString() : undefined,
  };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class IdempotencyStore {
  private mem = new Map<string, IdempotencyRecord>();

  // Returns the stored record for this key, or null if the key is unseen.
  async get(key: string): Promise<IdempotencyRecord | null> {
    if (!pool) return this.mem.get(key) ?? null;
    const { rows } = await pool.query(
      `SELECT key, client_id, login, tool, status, result, created_at, completed_at
       FROM idempotency_keys WHERE key = $1`,
      [key],
    );
    return rows[0] ? rowToRecord(rows[0]) : null;
  }

  // Atomically claim a key in 'pending' state. Returns { won, record }:
  //   won=true  → this caller inserted the row and must execute, then complete().
  //   won=false → another caller already owns the key; `record` is its current
  //               row (which may still be pending or already completed).
  // The Postgres path uses INSERT ... ON CONFLICT DO NOTHING so two racing
  // claims can never both win. The in-memory path checks-and-sets with no await
  // in between, so it is atomic within the single-threaded event loop.
  async claim(
    key: string, clientId: string, login: number | null, tool: string,
  ): Promise<{ won: boolean; record: IdempotencyRecord }> {
    if (!pool) {
      const existing = this.mem.get(key);
      if (existing) return { won: false, record: existing };
      const rec: IdempotencyRecord = {
        key, clientId, login, tool, status: "pending", result: null,
        createdAt: new Date().toISOString(),
      };
      this.mem.set(key, rec);
      return { won: true, record: rec };
    }
    const ins = await pool.query(
      `INSERT INTO idempotency_keys (key, client_id, login, tool, status)
       VALUES ($1, $2, $3, $4, 'pending')
       ON CONFLICT (key) DO NOTHING
       RETURNING key, client_id, login, tool, status, result, created_at, completed_at`,
      [key, clientId, login, tool],
    );
    if (ins.rows[0]) return { won: true, record: rowToRecord(ins.rows[0]) };
    const existing = await this.get(key);
    return { won: false, record: existing as IdempotencyRecord };
  }

  // Mark a claimed key 'completed' and store its result. Called only by the
  // claim winner, after the provider call returns.
  async complete(key: string, result: unknown): Promise<void> {
    if (!pool) {
      const rec = this.mem.get(key);
      if (rec) {
        rec.status = "completed";
        rec.result = result;
        rec.completedAt = new Date().toISOString();
      }
      return;
    }
    await pool.query(
      `UPDATE idempotency_keys
       SET status = 'completed', result = $2, completed_at = now()
       WHERE key = $1`,
      [key, JSON.stringify(result)],
    );
  }

  // Release a 'pending' claim whose execution failed, so the same key can be
  // retried later. Never removes a completed row.
  async release(key: string): Promise<void> {
    if (!pool) {
      const rec = this.mem.get(key);
      if (rec && rec.status === "pending") this.mem.delete(key);
      return;
    }
    await pool.query(
      `DELETE FROM idempotency_keys WHERE key = $1 AND status = 'pending'`,
      [key],
    );
  }

  // Poll for a key to reach 'completed', for a caller that lost the claim while
  // the winner was still executing. Returns the completed record, or null if it
  // is still pending after the timeout (caller should surface in_progress rather
  // than execute a duplicate).
  async awaitResult(
    key: string, { timeoutMs = 2000, intervalMs = 25 }: { timeoutMs?: number; intervalMs?: number } = {},
  ): Promise<IdempotencyRecord | null> {
    const deadline = Date.now() + timeoutMs;
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const rec = await this.get(key);
      if (rec && rec.status === "completed") return rec;
      if (Date.now() >= deadline) return null;
      await sleep(intervalMs);
    }
  }
}

export const idempotencyStore = new IdempotencyStore();
