import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { CliOptions, UpstreamApi } from "./types.js";

export const MODEL_ENV_VAR = "CODEX_MODEL";
export const UPSTREAM_API_ENV_VAR = "CODEX_UPSTREAM_API";
export const PROXY_PORT_ENV_VAR = "CODEX_PROXY_PORT";

export function loadProjectEnvironment(cwd = process.cwd()): void {
  const envPath = resolve(cwd, ".env");
  if (existsSync(envPath)) {
    process.loadEnvFile(envPath);
  }
}

export function resolveModelOption(
  options: CliOptions,
  environment: NodeJS.ProcessEnv = process.env
): string {
  const cliValue = options.model;
  if (typeof cliValue === "string" && cliValue.trim()) {
    return cliValue.trim();
  }
  return environment[MODEL_ENV_VAR]?.trim() || "";
}

export function resolveUpstreamApi(
  value: string | undefined
): UpstreamApi {
  const normalized = value?.trim().toLowerCase() || "responses";
  if (normalized === "responses" || normalized === "chat-completions") {
    return normalized;
  }
  throw new Error("CODEX_UPSTREAM_API must be either 'responses' or 'chat-completions'.");
}

export function resolveProxyPort(value: string | undefined): number {
  if (!value?.trim()) return 8765;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error("CODEX_PROXY_PORT must be an integer between 1024 and 65535.");
  }
  return port;
}
