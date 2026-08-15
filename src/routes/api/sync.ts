import { readBody, json } from "vinxi/http";
import { getApiUser, json: jsonAPI } from "~/lib/api-auth";
import { getControlPlaneStore } from "~/lib/control-plane-store";
import type { SyncOptions, WriteThroughOptions } from "~/lib/dns-backends/sync";

export async function POST() {
  const user = getApiUser();
  if (!user) return json({ error: "Unauthorized." }, 401);

  const body = await readBody<unknown>();
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return json({ error: "The request body must be valid JSON." }, 400);
  }

  const action = body.action;
  if (action === "sync") {
    // Sync between backends
    const { sourceBackendId, targetBackendId, userId, zoneNames, dryRun } = body;
    if (!sourceBackendId || !targetBackendId || !userId) {
      return json({ error: "sourceBackendId, targetBackendId, and userId are required." }, 400);
    }

    try {
      const syncOptions: SyncOptions = {
        sourceBackendId,
        targetBackendId,
        userId,
        zoneNames,
        dryRun,
      };

      // Import sync function dynamically to avoid circular dependencies
      const { syncBackends } = await import("~/lib/dns-backends/sync");
      const result = await syncBackends(syncOptions);
      
      return json({ 
        success: true, 
        sync: { 
          zonesSynced: result.zonesSynced,
          recordsSynced: result.recordsSynced,
          errors: result.errors 
        } 
      });
    } catch (error) {
      return json({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  }

  // Write-through operations
  if (body.action === "writeThrough") {
    const { action: opAction, recordId, input, zoneId, secondaryBackendIds } = body;
    if (!opAction || !recordId || !input || !zoneId || !secondaryBackendIds) {
      return json({ error: "Missing required fields for writeThrough action." }, 400);
    }

    // Get primary backend from user's dnsBackend setting
    const store = getControlPlaneStore();
    const user = await store.findById(userId);
    const primaryBackendId = user?.dnsBackend || "sqlite";

    const options: WriteThroughOptions = {
      primaryBackendId,
      secondaryBackendIds,
      userId: userId,
    };

    try {
      const { createRecord, updateRecord, deleteRecord } = await import("~/lib/dns-backends/sync");
      
      if (opAction === "create") {
        const recordInput = {
          type: input.type,
          name: input.name,
          content: input.content,
          ttl: input.ttl,
          proxied: input.proxied || false,
        };
        const record = await createRecord(input, zoneId, options);
        return json({ success: true, record });
      } else if (opAction === "update") {
        const recordInput = {
          type: input.type,
          name: input.name,
          content: input.content,
          ttl: input.ttl,
          proxied: input.proxied || false,
        };
        const record = await updateRecord(recordId, recordInput, zoneId, options);
        return json({ success: true, record });
      } else if (opAction === "delete") {
        const deleted = await deleteRecord(recordId, zoneId, options);
        return json({ success: true, deleted });
      }
    } catch (error) {
      return json({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  }

  return json({ error: "Invalid action." }, 400);
}