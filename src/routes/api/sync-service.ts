import { createTenantBackendRegistry } from "../../lib/backend-runtime.ts";
import { syncBackends, validateWriteThroughBackendIds, WriteThroughPartialError, writeThroughCreateRecord, writeThroughDeleteRecord, writeThroughUpdateRecord } from "../../lib/dns-backends/sync.ts";
import type { BackendRegistry } from "../../lib/dns-backends/types.ts";
import { validateRecordInput, validateZoneName } from "../../lib/dns-security.ts";
import { dnsRecordTypes, type DnsRecordInput } from "../../lib/domain.ts";

type User = { id: string } | null;
type Audit = (event: { userId: string; actorId: string; action: string; resource: string; result: string }) => void;
type Dependencies = { resolve?: (userId: string) => Promise<BackendRegistry>; audit?: Audit };
export type ServiceResult = { status: number; body: Record<string, unknown> };

export async function handleSyncOperation(user: User, body: unknown, dependencies: Dependencies = {}): Promise<ServiceResult> {
  if (!user) return result(401, { error: "Unauthorized." });
  const audit = dependencies.audit ?? (() => {});
  if (!body || typeof body !== "object" || Array.isArray(body)) { audit({ userId: user.id, actorId: user.id, action: "backend.sync", resource: "request", result: "failure" }); return result(400, { error: "The request body must be valid JSON." }); }
  const value = body as Record<string, unknown>;
  const action = value.action;
  const recordAudit = (name: string, resource: string, outcome: string) => audit({ userId: user.id, actorId: user.id, action: name, resource, result: outcome });
  try {
    const registry = await (dependencies.resolve ?? createTenantBackendRegistry)(user.id);
    if (action === "sync") {
      const source = string(value.sourceBackendId); const target = string(value.targetBackendId);
      if (!source || !target || !registry.get(source) || !registry.get(target)) { recordAudit("backend.sync", "backend:invalid", "failure"); return result(400, { error: "Invalid source or target backend." }); }
      if (value.zoneNames !== undefined && (!Array.isArray(value.zoneNames) || value.zoneNames.some((name) => typeof name !== "string" || !validateZoneName(name)))) { recordAudit("backend.sync", `${source}:${target}`, "failure"); return result(400, { error: "Invalid zoneNames." }); }
      const sync = await syncBackends({ sourceBackendId: source, targetBackendId: target, userId: user.id, zoneNames: value.zoneNames as string[] | undefined, dryRun: value.dryRun === true, registry });
      const outcome = sync.errors.length ? "failure" : "success"; recordAudit("backend.sync", `${source}:${target}`, outcome);
      return result(200, { success: true, sync });
    }
    if (action !== "writeThrough") return result(400, { error: "Invalid action." });
    const operation = value.operation; const zoneId = string(value.zoneId); const secondary = value.secondaryBackendIds;
    if (!zoneId || !Array.isArray(secondary) || secondary.some((id) => typeof id !== "string" || !registry.get(id)) || !validateWriteThroughBackendIds("sqlite-builtin", secondary as string[])) { recordAudit("dns.write_through", "backend:invalid", "failure"); return result(400, { error: "Invalid write-through backends." }); }
    const options = { primaryBackendId: "sqlite-builtin", secondaryBackendIds: secondary as string[], userId: user.id, registry };
    const recordId = string(value.recordId);
    if (operation === "delete") {
      if (!recordId) { recordAudit("dns.write_through.delete", "record:invalid", "failure"); return result(400, { error: "recordId is required." }); }
      const deleted = await writeThroughDeleteRecord(recordId, zoneId, options); recordAudit("dns.write_through.delete", `record:${recordId}`, deleted ? "success" : "not_found");
      return result(200, { success: true, deleted });
    }
    const input = parseRecord(value.input);
    if (!input) { recordAudit("dns.write_through", "record:invalid", "failure"); return result(400, { error: "Invalid DNS record." }); }
    if (operation === "create") {
      const record = await writeThroughCreateRecord(input, zoneId, options); recordAudit("dns.write_through.create", `record:${record.id}`, "success"); return result(200, { success: true, record });
    }
    if (operation === "update" && recordId) {
      const record = await writeThroughUpdateRecord(recordId, input, zoneId, options); recordAudit("dns.write_through.update", `record:${recordId}`, "success"); return result(200, { success: true, record });
    }
    recordAudit("dns.write_through", "operation:invalid", "failure"); return result(400, { error: "Invalid write-through operation." });
  } catch (error) {
    if (error instanceof WriteThroughPartialError) {
      const actionName = `dns.write_through.${error.operation}`;
      const primary = error.operation === "delete" ? { deleted: error.primaryResult } : { record: error.primaryResult };
      recordAudit(actionName, `reconciliation:${error.reconciliationId}`, "partial");
      return result(207, { success: false, partial: true, operation: error.operation, ...primary, successfulSecondaryIds: error.successfulSecondaryIds, secondaryFailures: error.failures, reconciliationId: error.reconciliationId, retryGuidance: error.retryGuidance });
    }
    const name = action === "sync" ? "backend.sync" : "dns.write_through"; recordAudit(name, "operation", "failure");
    return result(500, { error: "The operation failed." });
  }
}

function parseRecord(value: unknown): DnsRecordInput | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.type !== "string" || !dnsRecordTypes.includes(v.type as DnsRecordInput["type"]) || typeof v.name !== "string" || typeof v.content !== "string" || typeof v.ttl !== "string" || typeof v.proxied !== "boolean") return null;
  const input = { type: v.type as DnsRecordInput["type"], name: v.name.trim(), content: v.content.trim(), ttl: v.ttl.trim(), proxied: v.proxied };
  return validateRecordInput(input) ? input : null;
}
function string(value: unknown): string { return typeof value === "string" && value.length <= 256 ? value : ""; }
function result(status: number, body: Record<string, unknown>): ServiceResult { return { status, body }; }
