export interface CoreDnsClientConfig {
  baseUrl: string;
  timeout?: number;
}

export interface CoreDnsHealthResponse {
  status: string;
  version?: string;
  uptime?: string;
}

export class CoreDnsClient {
  private baseUrl: string;
  private timeout: number;

  constructor(config: CoreDnsClientConfig) {
    this.baseUrl = config.baseUrl.replace(/\/$/, "");
    this.timeout = config.timeout ?? 5000;
  }

  async reload(): Promise<void> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeout);

    try {
      const response = await fetch(`${this.baseUrl}/reload`, {
        method: "POST",
        redirect: "error",
        signal: controller.signal,
        headers: {
          "Content-Type": "application/json",
        },
      });

      clearTimeout(timeoutId);

      if (!response.ok) {
        const errorText = await response.text().catch(() => "");
        throw new Error(
          `CoreDNS reload failed with ${response.status}: ${errorText || response.statusText}`
        );
      }
    } catch (error) {
      clearTimeout(timeoutId);
      if (error instanceof Error && error.name === "AbortError") {
        throw new Error(`CoreDNS reload timeout after ${this.timeout}ms`);
      }
      throw error;
    }
  }

  async healthCheck(): Promise<CoreDnsHealthResponse> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeout);

    try {
      const response = await fetch(`${this.baseUrl}/health`, {
        redirect: "error",
        signal: controller.signal,
      });

      clearTimeout(timeoutId);

      if (!response.ok) {
        return {
          status: "unhealthy",
          version: response.headers.get("x-coredns-version") || undefined,
        };
      }

      const data = await response.json().catch(() => ({}));
      return {
        status: "healthy",
        version: data.version || response.headers.get("x-coredns-version") || undefined,
        uptime: data.uptime,
      };
    } catch {
      clearTimeout(timeoutId);
      return {
        status: "unhealthy",
      };
    }
  }

  async getMetrics(): Promise<Record<string, unknown> | null> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeout);

    try {
      const response = await fetch(`${this.baseUrl}/metrics`, {
        redirect: "error",
        signal: controller.signal,
      });

      clearTimeout(timeoutId);

      if (!response.ok) return null;
      return (await response.json()) as Record<string, unknown>;
    } catch {
      clearTimeout(timeoutId);
      return null;
    }
  }

  // Test if the reload endpoint is accessible
  async testConnection(): Promise<{ reachable: boolean; latencyMs: number; error?: string }> {
    const start = Date.now();
    try {
      const health = await this.healthCheck();
      return {
        reachable: health.status === "healthy",
        latencyMs: Date.now() - start,
        error: health.status === "healthy" ? undefined : "Health check failed",
      };
    } catch (error) {
      return {
        reachable: false,
        latencyMs: Date.now() - start,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
}

// Factory function for creating client from config
export function createCoreDnsClient(config: {
  reloadUrl: string;
  timeout?: number;
}): CoreDnsClient {
  return new CoreDnsClient({
    baseUrl: config.reloadUrl,
    timeout: config.timeout,
  });
}
