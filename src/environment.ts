import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { CliOptions } from "./types.js";

export const MODEL_ENV_VAR = "CODEX_MODEL";

/**
 * Load an optional project-local .env file. Existing process environment
 * variables retain precedence over values from the file.
 */
export function loadProjectEnvironment(cwd = process.cwd()): void {
  const envPath = resolve(cwd, ".env");
  if (existsSync(envPath)) {
    process.loadEnvFile(envPath);
  }
}

/**
 * Resolve the upstream model without embedding a provider/model ID in code.
 * Explicit CLI input wins, followed by CODEX_MODEL, then an interactive prompt.
 */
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
