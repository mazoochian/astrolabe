import { spawn } from "node:child_process";

export interface DnsmasqClientConfig {
  baseUrl?: string;
  username?: string;
  password?: string;
  timeout?: number;
  reloadCommand?: string;
}

export interface DnsmasqApiResponse {
  version?: string;
  status?: string;
  config?: string;
  [key: string]: unknown;
}

export class DnsmasqClient {
  private baseUrl: string | undefined;
  private username: string | undefined;
  private password: string | undefined;
  private timeout: number;
  private reloadCommand: string | undefined;

  constructor(config: DnsmasqClientConfig) {
    this.baseUrl = config.baseUrl?.replace(/\/$/);
    this.username = config.username;
    this.password = config.password;
    this.timeout = config.timeout ?? 5000;
    this.reloadCommand = config.reloadCommand;
  }

  private getAuthHeader(): string | undefined {
    if (this.username && this.password) {
      return `Basic ${btoa(`${this.username}:${this.password}`)}`;
    }
    return undefined;
  }

  private async request<T>(
    endpoint: string,
    options: RequestInit = {}
  ): Promise<{ ok: boolean; status: number; data?: T; error?: string }> {
    if (!this.baseUrl) {
      return { ok: false, status: 0, error: "No API URL configured" };
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeout);

    const headers = new Headers(options.headers);
    const auth = this.getAuthHeader();
    if (auth) {
      headers.set("Authorization", auth);
    }
    headers.set("Content-Type", "application/json");

    try {
      const response = await fetch(`${this.baseUrl}${endpoint}`, {
        ...options,
        headers,
        signal: controller.signal,
      });

      clearTimeout(timeoutId);

      if (!response.ok) {
        const errorText = await response.text().catch(() => "");
        return {
          ok: false,
          status: response.status,
          error: errorText || response.statusText,
        };
      }

      const contentType = response.headers.get("content-type");
      if (contentType?.includes("application/json")) {
        const data = (await response.json()) as T;
        return { ok: true, status: response.status, data };
      } else {
        const text = await response.text();
        return { ok: true, status: response.status, data: text as unknown as T };
      }
    } catch (error) {
      clearTimeout(timeoutId);
      if (error instanceof Error && error.name === "AbortError") {
        return { ok: false, status: 0, error: `Request timeout after ${this.timeout}ms` };
      }
      return { ok: false, status: 0, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async reload(): Promise<{ success: boolean; method: "api" | "sighup"; error?: string }> {
    // Try API first if configured
    if (this.baseUrl) {
      const result = await this.request("/api/v1/reload", { method: "POST" });
      if (result.ok) {
        return { success: true, method: "api" };
      }
      // If API fails, fall back to SIGHUP
    }

    // Fallback to SIGHUP
    return this.reloadViaSighup();
  }

  private async reloadViaSighup(): Promise<{ success: boolean; method: "sighup"; error?: string }> {
    const command = this.reloadCommand || "pkill -HUP dnsmasq";

    return new Promise((resolve) => {
      const child = spawn(command, { shell: true });

      child.on("close", (code) => {
        if (code === 0) {
          resolve({ success: true, method: "sighup" });
        } else {
          resolve({
            success: false,
            method: "sighup",
            error: `SIGHUP command failed with exit code ${code}`,
          });
        }
      });

      child.on("error", (error) => {
        resolve({ success: false, method: "sighup", error: error.message });
      });
    });
  }

  async getConfig(): Promise<{ success: boolean; config?: string; error?: string }> {
    if (!this.baseUrl) {
      return { success: false, error: "No API URL configured" };
    }

    const result = await this.request<string>("/api/v1/config");
    if (result.ok && result.data) {
      return { success: true, config: result.data };
    }
    return { success: false, error: result.error || "Failed to get config" };
  }

  async getStatus(): Promise<{ success: boolean; status?: DnsmasqApiResponse; error?: string }> {
    if (!this.baseUrl) {
      return { success: false, error: "No API URL configured" };
    }

    const result = await this.request<DnsmasqApiResponse>("/api/v1/status");
    if (result.ok && result.data) {
      return { success: true, status: result.data };
    }
    return { success: false, error: result.error || "Failed to get status" };
  }

  async healthCheck(): Promise<{
    reachable: boolean;
    latencyMs: number;
    method: "api" | "sighup" | "none";
    version?: string;
    error?: string;
  }> {
    const start = Date.now();

    // Try API health check first
    if (this.baseUrl) {
      const result = await this.request<DnsmasqApiResponse>("/api/v1/status");
      if (result.ok && result.data) {
        return {
          reachable: true,
          latencyMs: Date.now() - start,
          method: "api",
          version: result.data.version,
        };
      }
    }

    // Try SIGHUP as a connectivity test (just check if process exists)
    if (this.reloadCommand) {
      try {
        const { spawnSync } = await import("node:child_process");
        const result = spawnSync("pgrep", ["dnsmasq"]);
        if (result.status === 0) {
          return {
            reachable: true,
            latencyMs: Date.now() - start,
            method: "sighup",
          };
        }
      } catch {
        // Ignore
      }
    }

    return {
      reachable: false,
      latencyMs: Date.now() - start,
      method: "none",
      error: "No API URL configured and DNSmasq process not found",
    };
  }

  async testConnection(): Promise<{
    reachable: boolean;
    latencyMs: number;
    method: "api" | "sighup" | "none";
    error?: string;
  }> {
    return this.healthCheck();
  }
}

export function createDnsmasqClient(config: {
  apiUrl?: string;
  apiUser?: string;
  apiPassword?: string;
  timeout?: number;
  reloadCommand?: string;
}): DnsmasqClient {
  return new DnsmasqClient({
    baseUrl: config.apiUrl,
    username: config.apiUser,
    password: config.apiPassword,
    timeout: config.timeout,
    reloadCommand: config.reloadCommand,
  });
}