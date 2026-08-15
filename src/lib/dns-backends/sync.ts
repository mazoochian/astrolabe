import type {
  BackendType,
  BackendConfig,
  ZonesResult,
  RecordsResult,
  SyncResult,
  ZoneInput,
  DnsRecordInput,
} from "./types";
import { backendRegistry } from "./index";

/**
 * Options for syncing between backends
 */
export interface SyncOptions {
  /** Source backend ID (e.g., "sqlite") */
  sourceBackendId: string;
  /** Target backend ID (e.g., "coredns" or "dnsmasq") */
  targetBackendId: string;
  /** User ID to sync for */
  userId: string;
  /** Optional list of zone names to sync (if not provided, sync all zones) */
  zoneNames?: string[];
  /** Set to true to perform a dry run without actually modifying backends */
  dryRun?: boolean;
  /** Optional callback to track sync progress */
  onProgress?: (progress: { zones: number; records: number }) => void;
}

/**
 * Options for write-through operations
 */
export interface WriteThroughOptions {
  /** Primary backend ID (the main backend to write to) */
  primaryBackendId: string;
  /** Secondary backend IDs to also write to */
  secondaryBackendIds: string[];
  /** User ID to operate for */
  userId: string;
}

/**
 * Result of a sync operation
 */
export interface SyncResult {
  /** Number of zones successfully synced */
  zonesSynced: number;
  /** Number of records successfully synced */
  recordsSynced: number;
  /** Array of error messages if any occurred */
  errors: string[];
}

/**
 * Syncs zones and records from a source backend to a target backend.
 * @param options.syncOptions - Configuration for the sync operation
 * @returns Promise resolving to a SyncResult
 */
export async function syncBackends(options: SyncOptions): Promise<SyncResult> {
  const { sourceBackendId, targetBackendId, userId, zoneNames, dryRun, onProgress } = options;
  const sourceBackend = backendRegistry.get(sourceBackendId);
  const targetBackend = backendRegistry.get(targetBackendId);

  if (!sourceBackend) {
    throw new Error(`Source backend ${sourceBackendId} not found`);
  }
  if (!targetBackend) {
    throw new Error(`Target backend ${targetBackendId} not found`);
  }

  const errors: string[] = [];
  let zonesSynced = 0;
  let recordsSynced = 0;

  try {
    // Get zones from source backend
    const sourceZones: ZonesResult = await sourceBackend.listZones(userId);
    const zonesToSync = zoneNames 
      ? sourceZones.filter(z => zoneNames!.includes(z.name)) 
      : sourceZones;

    // Process each zone
    for (const zone of zonesToSync) {
      // Get zone from target backend (try by ID or name)
      let targetZone = await targetBackend.getZone(userId, zone.id);
      if (!targetZone) {
        targetZone = await targetBackend.listZones(userId)
          .find(z => z.name === zone.name) || 
          await targetBackend.getZone(userId, zone.name.replace(/^[^-]+-/, ""));
      }

      if (!targetZone) {
        // Create zone in target if it doesn't exist
        if (dryRun) {
          onProgress?.({ zones: 1, records: 0 });
          continue;
        }
        targetZone = await targetBackend.createZone(userId, {
          name: zone.name,
          status: zone.status,
        });
      }

      // Sync records for this zone
      const sourceRecords: RecordsResult = await sourceBackend.listRecords(userId, zone.id);
      const existingTargetRecords = targetZone 
        ? await targetBackend.listRecords(userId, targetZone.id) 
        : [];

      const targetRecordMap = new Map(
        existingTargetRecords.map(r => [r.name + r.type, r.id])
      );

      for (const sourceRecord of sourceRecords) {
        const targetKey = sourceRecord.name + sourceRecord.type;
        if (targetRecordMap.has(targetKey)) continue; // Skip if exists

        if (dryRun) {
          onProgress?.({ zones: 0, records: 1 });
          continue;
        }

        // Create record in target backend
        await targetBackend.createRecord(userId, targetZone.id, sourceRecord);
        recordsSynced++;
      }

      zonesSynced++;
      onProgress?.({ zones: zonesSynced, records: recordsSynced });
    }

    return { zonesSynced, recordsSynced, errors };
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
    if (onProgress) onProgress({ zones: zonesSynced, records: recordsSynced });
    return { zonesSynced, recordsSynced, errors };
  }
}

/**
 * Creates a record in the primary backend and propagates to secondary backends
 * @param input - DNS record input data
 * @param zoneId - Target zone ID
 * @param options - Write-through configuration
 * @returns Promise resolving to the created record
 */
export async function writeThroughCreateRecord(
  input: DnsRecordInput,
  zoneId: string,
  options: WriteThroughOptions
): Promise<DnsRecord> {
  const { primaryBackendId, secondaryBackendIds, userId } = options;
  const primaryBackend = backendRegistry.get(primaryBackendId);
  
  if (!primaryBackend) {
    throw new Error(`Primary backend ${primaryBackendId} not found`);
  }

  // Create record in primary backend
  const record = await primaryBackend.createRecord(userId, zoneId, input);

  // Propagate to secondary backends
  const errors: string[] = [];
  for (const secondaryId of secondaryBackendIds) {
    try {
      const secondaryBackend = backendRegistry.get(secondaryId);
      if (!secondaryBackend) continue;

      // Find corresponding zone in secondary backend
      const secondaryZones = await secondaryBackend.listZones(userId);
      const secondaryZone = secondaryZones.find(z => 
        z.name === zoneId.replace(/^[^-]+-/, "") || z.id === zoneId
      );

      if (secondaryZone) {
        await secondaryBackend.createRecord(userId, secondaryZone.id, input);
      }
    } catch (error) {
      errors.push `${secondaryId}: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  if (errors.length > 0) {
    console.warn(`Write-through propagation failed:`, errors);
  }

  return record;
}

/**
 * Updates a record in the primary backend and propagates to secondary backends
 * @param recordId - ID of the record to update
 * @param input - Updated record data
 * @param zoneId - Target zone ID
 * @param options - Write-through configuration
 * @returns Promise resolving to the updated record
 */
export async function writeThroughUpdateRecord(
  recordId: string,
  input: DnsRecordInput,
  zoneId: string,
  options: WriteThroughOptions
): Promise<DnsRecord> {
  const { primaryBackendId, secondaryBackendIds, userId } = options;
  const primaryBackend = backendRegistry.get(primaryBackendId);

  if (!primaryBackend) {
    throw new Error(`Primary backend ${primaryBackendId} not found`);
  }

  // Update record in primary backend
  const record = await primaryBackend.updateRecord(userId, recordId, input);

  // Propagate to secondary backends
  const errors: string[] = [];
  for (const secondaryId of secondaryBackendIds) {
    try {
      const secondaryBackend = backendRegistry.get(secondaryId);
      if (!secondaryBackend) continue;

      // Find corresponding zone in secondary backend
      const secondaryZones = await secondaryBackend.listZones(userId);
      const secondaryZone = secondaryZones.find(z => 
        z.name === zoneId.replace(/^[^-]+-/, "") || z.id === zoneId
      );

      if (secondaryZone) {
        const secondaryRecords = await secondaryBackend.listRecords(userId, secondaryZone.id);
        const secondaryRecord = secondaryRecords.find(
          r => r.name === input.name && r.type === input.type && r.content === input.content
        );

        if (secondaryRecord) {
          await secondaryBackend.updateRecord(userId, secondaryRecord.id, input);
        }
      }
    } catch (error) {
      errors.push `${secondaryId}: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  if (errors.length > 0) {
    console.warn(`Write-through propagation failed:`, errors);
  }

  return record;
}

/**
 * Deletes a record from the primary backend and propagates to secondary backends
 * @param recordId - ID of the record to delete
 * @param zoneId - Target zone ID
 * @param options - Write-through configuration
 * @returns Promise resolving to true if deleted, false otherwise
 */
export async function writeThroughDeleteRecord(
  recordId: string,
  zoneId: string,
  options: WriteThroughOptions
): Promise<boolean> {
  const { primaryBackendId, secondaryBackendIds, userId } = options;
  const primaryBackend = backendRegistry.get(primaryBackendId);

  if (!primaryBackend) {
    throw new Error(`Primary backend ${primaryBackendId} not found`);
  }

  // Get record info for propagation
  const record = await primaryBackend.getRecord(userId, zoneId, recordId);
  if (!record) return false;

  // Delete from primary backend
  const deleted = await primaryBackend.deleteRecord(userId, recordId);

  // Delete from secondary backends
  const errors: string[] = [];
  if (deleted) {
    for (const secondaryId of secondaryBackendIds) {
      try {
        const secondaryBackend = backendRegistry.get(secondaryId);
        if (!secondaryBackend) continue;

        // Find corresponding zone in secondary backend
        const secondaryZones = await secondaryBackend.listZones(userId);
        const secondaryZone = secondaryZones.find(z => 
          z.name === zoneId.replace(/^[^-]+-/, "") || z.id === zoneId
        );

        if (secondaryZone) {
          const secondaryRecords = await secondaryBackend.listRecords(userId, secondaryZone.id);
          const secondaryRecord = secondaryRecords.find(
            r => r.name === record.name && r.type === record.type && r.content === record.content
          );

          if (secondaryRecord) {
            await secondaryBackend.deleteRecord(userId, secondaryZone.id, secondaryRecord.id);
          }
        }
      } catch (error) {
        errors.push `${secondaryId}: ${error instanceof Error ? error.message : String(error)}`;
      }
    }
  }

  if (errors.length > 0) {
    console.warn(`Write-through propagation failed:`, errors);
  }

  return deleted;
}
