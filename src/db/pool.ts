import pg from "pg";
import { config } from "../config/env.js";

// Single shared pg Pool for the whole process, created from DATABASE_URL.
//
// On Railway this MUST be the Supabase *connection pooler* string (the
// "Transaction"/pooler endpoint, host like aws-0-<region>.pooler.supabase.com
// on port 6543), NOT the direct db.<ref>.supabase.co:5432 connection — the
// direct connection doesn't survive a serverless/container fleet well.
//
// We use Postgres only when DATABASE_URL is set AND we're not running tests.
// Under NODE_ENV=test (vitest sets this) we force `null` so the token store and
// audit log fall back to their in-memory implementations — the test suite stays
// fast and offline and can NEVER touch a live database, even if a DATABASE_URL
// happens to be present in the environment.
const { Pool } = pg;

const usePostgres = Boolean(config.databaseUrl) && config.nodeEnv !== "test";

export const pool: pg.Pool | null = usePostgres
  ? new Pool({ connectionString: config.databaseUrl })
  : null;
