import { isIP } from "node:net";
import type { DnsRecordInput } from "./domain.ts";

const safeName = /^(?:@|\*|[a-zA-Z0-9_](?:[a-zA-Z0-9_-]{0,61}[a-zA-Z0-9_])?(?:\.[a-zA-Z0-9_](?:[a-zA-Z0-9_-]{0,61}[a-zA-Z0-9_])?)*)$/;

export function validateZoneName(value: string): boolean {
  return value.length <= 253 && !value.includes("..") && safeName.test(value) && value !== "@" && value !== "*";
}

export function validateRecordInput(input: DnsRecordInput): boolean {
  if (!safeName.test(input.name) || input.name.length > 253 || /[\0\r\n]/.test(input.content) || input.content.length > 2048) return false;
  if (!/^(?:Auto|\d+(?:\s*(?:s|min|h|hour|hours))?)$/.test(input.ttl) || input.ttl.length > 32) return false;
  if (input.type === "A") return isIP(input.content) === 4;
  if (input.type === "AAAA") return isIP(input.content) === 6;
  if (["CNAME", "NS"].includes(input.type)) return validateZoneName(input.content.replace(/\.$/, ""));
  return true;
}

export function createRateLimiter(options: { limit: number; windowMs: number; maxBuckets?: number }) {
  const buckets = new Map<string, number[]>();
  const cleanup = (now = Date.now()) => { for (const [key, times] of buckets) if (!times.some((time) => now - time < options.windowMs)) buckets.delete(key); };
  return { allow(key: string, now = Date.now()): boolean {
    cleanup(now);
    const max = options.maxBuckets ?? 10_000;
    if (!buckets.has(key) && buckets.size >= max) buckets.delete(buckets.keys().next().value as string);
    const recent = (buckets.get(key) ?? []).filter((time) => now - time < options.windowMs);
    if (recent.length >= options.limit) { buckets.set(key, recent); return false; }
    recent.push(now); buckets.set(key, recent); return true;
  }, cleanup, size: () => buckets.size };
}
