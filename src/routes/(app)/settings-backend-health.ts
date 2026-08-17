const MAX_HEALTH_ERROR_LENGTH = 200;

export async function parseBackendHealthResponse(response: Response): Promise<string> {
  let data: unknown;
  try {
    data = await response.json();
  } catch {
    throw new Error("Invalid backend health response.");
  }

  if (!isRecord(data) || !isRecord(data.health) || typeof data.health.healthy !== "boolean") {
    throw new Error("Invalid backend health response.");
  }

  if (data.health.healthy) return "Healthy";
  if (typeof data.health.error === "string" && data.health.error.trim()) {
    return data.health.error.trim().slice(0, MAX_HEALTH_ERROR_LENGTH);
  }
  return "Unhealthy";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
