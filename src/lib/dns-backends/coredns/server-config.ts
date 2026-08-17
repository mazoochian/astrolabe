import { isAbsolute } from "node:path";
import { validateZoneName } from "../../dns-security.ts";

const coreFilePath = /^\/[A-Za-z0-9._/-]+$/;

export function assertCoreDnsFilesystemPath(path: string): void {
  if (!isAbsolute(path) || !coreFilePath.test(path)) {
    throw new Error("Invalid CoreDNS filesystem path; use an absolute path without whitespace or Corefile metacharacters.");
  }
}

export function generateCoreDnsServerSnippet(zoneName: string, zoneFilePath: string): string {
  if (!validateZoneName(zoneName)) throw new Error("Invalid CoreDNS zone name.");
  assertCoreDnsFilesystemPath(zoneFilePath);

  return `${zoneName} {
  file ${zoneFilePath} ${zoneName} {
    reload 2s
  }
}
`;
}
