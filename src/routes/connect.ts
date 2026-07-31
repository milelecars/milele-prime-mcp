import { Router, type Request, type Response } from "express";
import { ConnectService, type ConnectDeps } from "../auth/connect.js";
import { RateLimiter } from "../middleware/ratelimit.js";

// The CRM "Connect AI Assistant" HTTP surface. Mounted on the existing Express
// app under /connect, separate from /mcp. All logic lives in ConnectService;
// this layer only does request parsing, rate-limiting, and status mapping.

function bearer(req: Request): string {
  return (req.headers.authorization ?? "").replace(/^Bearer /, "");
}

/**
 * Express 4 does NOT catch a rejected promise from an async handler: it becomes
 * an unhandled rejection, which Node terminates the process over. A transient
 * Postgres failure during token issuance would therefore kill the server and,
 * on Railway, crash-loop it. Every async route goes through this instead.
 */
function asyncRoute(fn: (req: Request, res: Response) => Promise<unknown>) {
  return (req: Request, res: Response) => {
    void fn(req, res).catch((err) => {
      console.error(JSON.stringify({ route_error: String(err), path: req.path }));
      if (!res.headersSent) res.status(500).json({ error: "internal_error" });
    });
  };
}

export function connectRouter(deps: ConnectDeps): Router {
  const service = new ConnectService(deps);
  const router = Router();

  // Brute-force speed bump on the credential check: at most 5 initiate attempts
  // per IP per minute. Tunable; deliberately conservative.
  const initiateLimiter = new RateLimiter(5, 60_000);

  // POST /connect/initiate — credential check + ownership + status, then mint.
  // NOTE: req.body.login (if a caller sends one) is IGNORED — the service
  // resolves the login from the ownership record only.
  router.post("/initiate", asyncRoute(async (req, res) => {
    const key = req.ip ?? "unknown";
    if (!initiateLimiter.check(key)) {
      return res.status(429).json({ error: "rate_limited" });
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const result = await service.initiate({
      clientId: body.clientId,
      password: body.password,
      scope: body.scope,
    });
    if (result.ok) return res.status(result.status).json(result.data);
    return res.status(result.status).json({ error: result.error });
  }));

  // POST /connect/revoke — instant revocation. Accepts { token } (or client+token;
  // only the token is needed to revoke).
  router.post("/revoke", asyncRoute(async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const result = await service.revoke({ token: body.token });
    if (result.ok) return res.status(result.status).json(result.data);
    return res.status(result.status).json({ error: result.error });
  }));

  // GET /connect/activity — the caller's own audit trail, authn'd by bearer token.
  router.get("/activity", asyncRoute(async (req, res) => {
    const result = await service.activity(bearer(req));
    if (result.ok) return res.status(result.status).json(result.data);
    return res.status(result.status).json({ error: result.error });
  }));

  return router;
}
