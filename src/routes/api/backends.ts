import { readBody } from "vinxi/http";
import { getApiUser, json } from "~/lib/api-auth";
import { getControlPlaneStore } from "~/lib/control-plane-store";
import { createRateLimiter } from "~/lib/dns-security";
import { getUserStore } from "~/lib/user-store";
import { getBackendConfigs, saveBackendConfig, testBackendConnection } from "./backends-service.ts";

const limiter = createRateLimiter({ limit: 10, windowMs: 60_000, maxBuckets: 10_000 });
const audit = (event: Parameters<ReturnType<typeof getControlPlaneStore>["recordAudit"]>[0]) => getControlPlaneStore().recordAudit(event);
function denied(userId: string) { audit({ userId, actorId: userId, action: "backend.rate_limit", resource: "backend:config", result: "denied" }); return json({ error: "Rate limit exceeded." }, 429); }

export function GET() { const user = getApiUser(); return user ? json(getBackendConfigs(user.id, getUserStore())) : json({ error: "Unauthorized." }, 401); }
export async function PATCH() {
  const user = getApiUser(); if (!user) return json({ error: "Unauthorized." }, 401); if (!limiter.allow(user.id)) return denied(user.id);
  const body = await readBody<Record<string, unknown>>().catch(() => null); if (!body) return json({ error: "Invalid backend configuration." }, 400);
  const response = saveBackendConfig(user.id, typeof body.type === "string" ? body.type : "", body.config, getUserStore(), audit); return json(response.body, response.status);
}
export async function POST() {
  const user = getApiUser(); if (!user) return json({ error: "Unauthorized." }, 401); if (!limiter.allow(user.id)) return denied(user.id);
  const body = await readBody<Record<string, unknown>>().catch(() => null); const type = typeof body?.type === "string" ? body.type : "";
  const response = await testBackendConnection(user.id, type, getUserStore(), undefined, audit); return json(response.body, response.status);
}
