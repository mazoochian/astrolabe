import type { DnsRecord, DnsRecordInput, Zone } from "../domain.ts";
import { backendRegistry } from "./index.ts";
import type { BackendRegistry, DnsBackend } from "./types.ts";
import { createHash } from "node:crypto";

const RECORD_TYPE_CARDINALITY: Record<DnsRecord["type"], "multi" | "singleton"> = {
  A: "multi",
  AAAA: "multi",
  MX: "multi",
  NS: "multi",
  TXT: "multi",
  SRV: "multi",
  CAA: "multi",
  CNAME: "singleton",
};

function isSingletonRecordType(type: DnsRecord["type"]): boolean {
  return RECORD_TYPE_CARDINALITY[type] === "singleton";
}

export type WriteThroughOperation = "create" | "update" | "delete";
export type SecondaryFailure = { secondaryBackendId: string; code: "SECONDARY_WRITE_FAILED" };

export class WriteThroughPartialError extends Error {
  readonly retryGuidance = "Reconcile the failed secondaries using the reconciliation ID; do not retry the primary mutation.";
  readonly operation: WriteThroughOperation;
  readonly primaryResult: DnsRecord | boolean;
  readonly successfulSecondaryIds: string[];
  readonly failures: SecondaryFailure[];
  readonly reconciliationId: string;
  constructor(
    operation: WriteThroughOperation,
    primaryResult: DnsRecord | boolean,
    successfulSecondaryIds: string[],
    failures: SecondaryFailure[],
    reconciliationId: string,
  ) {
    super("Primary mutation committed, but secondary propagation was incomplete.");
    this.name = "WriteThroughPartialError";
    this.operation = operation;
    this.primaryResult = primaryResult;
    this.successfulSecondaryIds = successfulSecondaryIds;
    this.failures = failures;
    this.reconciliationId = reconciliationId;
  }
}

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
  registry?: BackendRegistry;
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
  registry?: BackendRegistry;
}

export function validateWriteThroughBackendIds(primaryBackendId: string, secondaryBackendIds: string[]): boolean {
  return !secondaryBackendIds.includes(primaryBackendId)
    && new Set(secondaryBackendIds).size === secondaryBackendIds.length;
}

function assertValidWriteThroughBackendIds(primaryBackendId: string, secondaryBackendIds: string[]): void {
  if (!validateWriteThroughBackendIds(primaryBackendId, secondaryBackendIds)) {
    throw new Error("Secondary backend IDs must be unique and must not include the primary backend ID");
  }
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

async function getPrimaryZone(
  primaryBackend: DnsBackend,
  userId: string,
  zoneId: string,
): Promise<Zone> {
  const zone = await primaryBackend.getZone(userId, zoneId);
  if (!zone) throw new Error(`Primary zone ${zoneId} not found`);
  return zone;
}

async function findSecondaryZone(
  secondaryBackend: DnsBackend,
  userId: string,
  zoneName: string,
): Promise<Zone | undefined> {
  return (await secondaryBackend.listZones(userId)).find((zone) => zone.name === zoneName);
}

async function ensureSecondaryZone(
  secondaryBackend: DnsBackend,
  userId: string,
  primaryZone: Zone,
): Promise<Zone> {
  const existing = await findSecondaryZone(secondaryBackend, userId, primaryZone.name);
  if (existing) return existing;
  try {
    return await secondaryBackend.createZone(userId, {
      name: primaryZone.name,
      status: primaryZone.status,
    });
  } catch (error) {
    const concurrentlyCreated = await findSecondaryZone(secondaryBackend, userId, primaryZone.name);
    if (concurrentlyCreated) return concurrentlyCreated;
    throw error;
  }
}

/**
 * Syncs zones and records from a source backend to a target backend.
 * @param options.syncOptions - Configuration for the sync operation
 * @returns Promise resolving to a SyncResult
 */
export async function syncBackends(options: SyncOptions): Promise<SyncResult> {
  const { sourceBackendId, targetBackendId, userId, zoneNames, dryRun, onProgress } = options;
  const registry = options.registry ?? backendRegistry;
  const sourceBackend = registry.get(sourceBackendId);
  const targetBackend = registry.get(targetBackendId);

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
    const sourceZones = await sourceBackend.listZones(userId);
    const zonesToSync = zoneNames 
      ? sourceZones.filter(z => zoneNames!.includes(z.name)) 
      : sourceZones;

    // Process each zone
    for (const zone of zonesToSync) {
      let targetZone = (await targetBackend.listZones(userId)).find((candidate) => candidate.name === zone.name)
        ?? await targetBackend.getZone(userId, zone.id);
      const sourceRecords = await sourceBackend.listRecords(userId, zone.id);

      if (!targetZone) {
        if (dryRun) {
          zonesSynced++;
          recordsSynced += sourceRecords.length;
          onProgress?.({ zones: zonesSynced, records: recordsSynced });
          continue;
        }
        targetZone = await targetBackend.createZone(userId, {
          name: zone.name,
          status: zone.status,
        });
      }

      const existingTargetRecords = await targetBackend.listRecords(userId, targetZone.id);

      for (const sourceRecord of sourceRecords) {
        const matches = existingTargetRecords.filter((record) => record.name === sourceRecord.name && record.type === sourceRecord.type);
        if (matches.some((record) => record.content === sourceRecord.content)) continue;
        if (matches.length > 0 && isSingletonRecordType(sourceRecord.type)) {
          errors.push(`Conflict for ${sourceRecord.name} ${sourceRecord.type} in zone ${zone.name}`);
          continue;
        }

        if (dryRun) {
          recordsSynced++;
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
  assertValidWriteThroughBackendIds(primaryBackendId, secondaryBackendIds);
  const registry = options.registry ?? backendRegistry;
  const primaryBackend = registry.get(primaryBackendId);
  
  if (!primaryBackend) {
    throw new Error(`Primary backend ${primaryBackendId} not found`);
  }
  for (const secondaryId of secondaryBackendIds) {
    if (!registry.get(secondaryId)) throw new Error(`Secondary backend ${secondaryId} not found`);
  }
  const primaryZone = await getPrimaryZone(primaryBackend, userId, zoneId);

  // Create record in primary backend
  const record = await primaryBackend.createRecord(userId, zoneId, input);

  // Propagate to secondary backends
  const failures: SecondaryFailure[] = [];
  const successfulSecondaryIds: string[] = [];
  for (const secondaryId of secondaryBackendIds) {
    try {
      const secondaryBackend = registry.get(secondaryId);
      if (!secondaryBackend) throw new Error(`Secondary backend ${secondaryId} not found`);

      const secondaryZone = await ensureSecondaryZone(secondaryBackend, userId, primaryZone);
      await secondaryBackend.createRecord(userId, secondaryZone.id, input);
      successfulSecondaryIds.push(secondaryId);
    } catch {
      failures.push({ secondaryBackendId: secondaryId, code: "SECONDARY_WRITE_FAILED" });
    }
  }

  if (failures.length > 0) throw partial("create", record, successfulSecondaryIds, failures, userId, zoneId, record.id);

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
  assertValidWriteThroughBackendIds(primaryBackendId, secondaryBackendIds);
  const registry = options.registry ?? backendRegistry;
  const primaryBackend = registry.get(primaryBackendId);

  if (!primaryBackend) {
    throw new Error(`Primary backend ${primaryBackendId} not found`);
  }
  for (const secondaryId of secondaryBackendIds) {
    if (!registry.get(secondaryId)) throw new Error(`Secondary backend ${secondaryId} not found`);
  }
  const primaryZone = await getPrimaryZone(primaryBackend, userId, zoneId);
  const previousRecord = await primaryBackend.getRecord(userId, zoneId, recordId);
  if (!previousRecord) throw new Error(`Primary record ${recordId} not found`);

  // Update record in primary backend
  const record = await primaryBackend.updateRecord(userId, zoneId, recordId, input);

  // Propagate to secondary backends
  const failures: SecondaryFailure[] = [];
  const successfulSecondaryIds: string[] = [];
  for (const secondaryId of secondaryBackendIds) {
    try {
      const secondaryBackend = registry.get(secondaryId);
      if (!secondaryBackend) throw new Error(`Secondary backend ${secondaryId} not found`);

      const secondaryZone = await findSecondaryZone(secondaryBackend, userId, primaryZone.name);
      if (!secondaryZone) throw new Error(`Secondary zone ${primaryZone.name} not found`);
      const secondaryRecords = await secondaryBackend.listRecords(userId, secondaryZone.id);
      const secondaryRecord = secondaryRecords.find(
        r => r.name === previousRecord.name && r.type === previousRecord.type && r.content === previousRecord.content
      );

      if (secondaryRecord) {
        await secondaryBackend.updateRecord(userId, secondaryZone.id, secondaryRecord.id, input);
      } else {
        await secondaryBackend.createRecord(userId, secondaryZone.id, input);
      }
      successfulSecondaryIds.push(secondaryId);
    } catch {
      failures.push({ secondaryBackendId: secondaryId, code: "SECONDARY_WRITE_FAILED" });
    }
  }

  if (failures.length > 0) throw partial("update", record, successfulSecondaryIds, failures, userId, zoneId, record.id);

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
  assertValidWriteThroughBackendIds(primaryBackendId, secondaryBackendIds);
  const registry = options.registry ?? backendRegistry;
  const primaryBackend = registry.get(primaryBackendId);

  if (!primaryBackend) {
    throw new Error(`Primary backend ${primaryBackendId} not found`);
  }
  for (const secondaryId of secondaryBackendIds) {
    if (!registry.get(secondaryId)) throw new Error(`Secondary backend ${secondaryId} not found`);
  }
  const primaryZone = await getPrimaryZone(primaryBackend, userId, zoneId);

  // Get record info for propagation
  const record = await primaryBackend.getRecord(userId, zoneId, recordId);
  if (!record) return false;

  // Delete from primary backend
  const deleted = await primaryBackend.deleteRecord(userId, zoneId, recordId);

  // Delete from secondary backends
  const failures: SecondaryFailure[] = [];
  const successfulSecondaryIds: string[] = [];
  if (deleted) {
    for (const secondaryId of secondaryBackendIds) {
      try {
        const secondaryBackend = registry.get(secondaryId);
        if (!secondaryBackend) throw new Error(`Secondary backend ${secondaryId} not found`);

        const secondaryZone = await findSecondaryZone(secondaryBackend, userId, primaryZone.name);
        if (!secondaryZone) throw new Error(`Secondary zone ${primaryZone.name} not found`);
        const secondaryRecords = await secondaryBackend.listRecords(userId, secondaryZone.id);
        const secondaryRecord = secondaryRecords.find(
          r => r.name === record.name && r.type === record.type && r.content === record.content
        );

        if (secondaryRecord) {
          await secondaryBackend.deleteRecord(userId, secondaryZone.id, secondaryRecord.id);
        }
        successfulSecondaryIds.push(secondaryId);
      } catch {
        failures.push({ secondaryBackendId: secondaryId, code: "SECONDARY_WRITE_FAILED" });
      }
    }
  }

  if (failures.length > 0) throw partial("delete", deleted, successfulSecondaryIds, failures, userId, zoneId, recordId);

  return deleted;
}

function partial(operation: WriteThroughOperation, primaryResult: DnsRecord | boolean, successfulSecondaryIds: string[], failures: SecondaryFailure[], userId: string, zoneId: string, recordId: string): WriteThroughPartialError {
  const reconciliationId = createHash("sha256").update(JSON.stringify({ operation, userId, zoneId, recordId, successfulSecondaryIds, failures })).digest("hex");
  return new WriteThroughPartialError(operation, primaryResult, successfulSecondaryIds, failures, reconciliationId);
}
