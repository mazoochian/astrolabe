import { readBody } from "vinxi/http";
import { getApiUser, json } from "~/lib/api-auth";
import { getControlPlaneStore } from "~/lib/control-plane-store";
import { createRateLimiter } from "~/lib/dns-security";
import { handleSyncOperation } from "./sync-service.ts";

const syncLimiter = createRateLimiter({ limit: 10, windowMs: 60_000, maxBuckets: 10_000 });

export async function POST() {
  const user = getApiUser();
  if (!user) return json({ error: "Unauthorized." }, 401);
  const store = getControlPlaneStore();
  if (!syncLimiter.allow(user.id)) {
    store.recordAudit({ userId: user.id, actorId: user.id, action: "backend.sync", resource: "rate-limit", result: "denied" });
    return json({ error: "Rate limit exceeded." }, 429);
  }
  const body = await readBody<unknown>().catch(() => null);
  const response = await handleSyncOperation(user, body, { audit: (event) => store.recordAudit(event) });
  return json(response.body, response.status);
}
