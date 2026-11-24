import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { CliOptions, UpstreamApi } from "./types.js";

export const MODEL_ENV_VAR = "CODEX_MODEL";
export const UPSTREAM_API_ENV_VAR = "CODEX_UPSTREAM_API";
export const PROXY_PORT_ENV_VAR = "CODEX_PROXY_PORT";
export const MODEL_CONTEXT_WINDOW_ENV_VAR = "CODEX_MODEL_CONTEXT_WINDOW";
export const MODEL_AUTO_COMPACT_TOKEN_LIMIT_ENV_VAR = "CODEX_MODEL_AUTO_COMPACT_TOKEN_LIMIT";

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
  const normalized = value?.trim().toLowerCase() || "chat-completions";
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

/** Parses positive token counts such as "1000000", "1m", "900k", or "1.5m". */
export function parseTokenCount(value: string, settingName: string): number | undefined {
  const normalized = value.trim().toLowerCase();
  if (normalized === "auto") return undefined;

  const match = /^(\d+(?:\.\d+)?)([km]?)$/.exec(normalized);
  if (!match) {
    throw new Error(settingName + " must be a positive token count (for example 1000000, 1m, 900k) or 'auto'.");
  }

  const amount = Number(match[1]);
  const multiplier = match[2] === "m" ? 1_000_000 : match[2] === "k" ? 1_000 : 1;
  const tokenCount = amount * multiplier;
  if (!Number.isSafeInteger(tokenCount) || tokenCount <= 0) {
    throw new Error(settingName + " must resolve to a positive safe integer token count.");
  }
  return tokenCount;
}

export function resolveTokenCountOption(
  options: CliOptions,
  optionName: string,
  environment: NodeJS.ProcessEnv,
  environmentName: string,
  fallback?: number
): number | undefined {
  const cliValue = options[optionName];
  if (cliValue !== undefined) {
    if (typeof cliValue !== "string" || !cliValue.trim()) {
      throw new Error("--" + optionName + " requires a token count or 'auto'.");
    }
    return parseTokenCount(cliValue, "--" + optionName);
  }

  const environmentValue = environment[environmentName];
  if (environmentValue?.trim()) {
    return parseTokenCount(environmentValue, environmentName);
  }
  return fallback;
}

export function validateCompactionSettings(
  contextWindow: number | undefined,
  autoCompactTokenLimit: number | undefined
): void {
  if (
    contextWindow !== undefined &&
    autoCompactTokenLimit !== undefined &&
    autoCompactTokenLimit >= contextWindow
  ) {
    throw new Error(
      "Auto-compact threshold must be lower than the model context window. Leave it as 'auto' or choose a smaller value."
    );
  }
}
