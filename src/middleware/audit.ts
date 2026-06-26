import { pool } from "../db/pool.js";

// Structured audit log, backed by the audit_log table (001_init.sql). The
// console.log JSON line is kept so Railway logs still show every entry. When
// DATABASE_URL is unset (tests, local scaffold) it falls back to an in-memory
// buffer instead of inserting.
export interface AuditEntry {
  ts: string;
  clientId: string | null;
  login: number | null;
  tool: string;
  args: unknown;
  status: "ok" | "denied" | "error";
  detail?: string;
}

const buffer: AuditEntry[] = [];

export function audit(entry: Omit<AuditEntry, "ts">): void {
  const full: AuditEntry = { ...entry, ts: new Date().toISOString() };
  // Structured line so it's grep-able in Railway logs from day one.
  console.log(JSON.stringify({ audit: full }));

  if (!pool) {
    buffer.push(full);
    return;
  }
  // Fire-and-forget insert — audit must never block or break a tool call.
  pool
    .query(
      `INSERT INTO audit_log (ts, client_id, login, tool, args, status, detail)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [full.ts, full.clientId, full.login, full.tool, JSON.stringify(full.args), full.status, full.detail ?? null],
    )
    .catch((err) => console.error(JSON.stringify({ audit_error: String(err) })));
}

// Returns the audit trail for ONE client+login pair, oldest-first. This is the
// only read path behind GET /connect/activity: a caller is resolved from their
// token to exactly one {clientId, login}, and may see those rows and no others.
// Filtering on BOTH columns means a token can never surface another client's
// activity even if a login number were somehow shared.
export async function auditForClient(clientId: string, login: number, n = 200): Promise<AuditEntry[]> {
  if (!pool) {
    return buffer.filter((e) => e.clientId === clientId && e.login === login).slice(-n);
  }
  const { rows } = await pool.query(
    `SELECT ts, client_id, login, tool, args, status, detail
     FROM audit_log
     WHERE client_id = $1 AND login = $2
     ORDER BY ts DESC
     LIMIT $3`,
    [clientId, login, n],
  );
  return rows
    .map((r): AuditEntry => ({
      ts: new Date(r.ts).toISOString(),
      clientId: r.client_id,
      login: r.login === null ? null : Number(r.login),
      tool: r.tool,
      args: r.args,
      status: r.status,
      detail: r.detail ?? undefined,
    }))
    .reverse();
}

export async function auditTail(n = 50): Promise<AuditEntry[]> {
  if (!pool) return buffer.slice(-n);
  const { rows } = await pool.query(
    `SELECT ts, client_id, login, tool, args, status, detail
     FROM audit_log
     ORDER BY ts DESC
     LIMIT $1`,
    [n],
  );
  return rows
    .map((r): AuditEntry => ({
      ts: new Date(r.ts).toISOString(),
      clientId: r.client_id,
      login: r.login === null ? null : Number(r.login),
      tool: r.tool,
      args: r.args,
      status: r.status,
      detail: r.detail ?? undefined,
    }))
    .reverse();
}
