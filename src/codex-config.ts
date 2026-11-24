import TOML from "@iarna/toml";
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { PersistedState, ProviderProfile } from "./types.js";
import { getAppHome, getBackupsDir, getCodexConfigPath, getStatePath } from "./paths.js";

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

async function readState(): Promise<PersistedState | null> {
  try {
    return JSON.parse(await readFile(getStatePath(), "utf8")) as PersistedState;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error("Could not read the Codex 3P state file. Inspect or move it before continuing.");
  }
}

async function atomicWrite(filePath: string, data: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.tmp-${process.pid}`;
  await writeFile(temporaryPath, data, { encoding: "utf8", mode: 0o600 });
  await rename(temporaryPath, filePath);
}

function asConfigRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export function getCodexProviderBaseUrl(profile: ProviderProfile): string {
  if ((profile.upstreamApi || "responses") === "chat-completions") {
    const port = profile.proxyPort ?? 8765;
    return "http://127.0.0.1:" + String(port) + "/v1";
  }
  return profile.baseUrl;
}

function parseConfig(text: string): Record<string, unknown> {
  if (!text.trim()) return {};
  const parsed = TOML.parse(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Codex config.toml did not parse as a TOML table.");
  }
  return parsed as Record<string, unknown>;
}

export function buildProviderConfig(
  currentText: string,
  profile: ProviderProfile,
  helperPath: string,
  previousManagedProviderId?: string
): string {
  const config = parseConfig(currentText);

  // These are top-level Codex settings. Older/manual configs may accidentally
  // place them below [windows], where Codex reads them as windows.model and
  // windows.model_provider and ignores them. Preserve the rest of [windows].
  const windowsConfig = asConfigRecord(config.windows);
  if (windowsConfig) {
    delete windowsConfig.model;
    delete windowsConfig.model_provider;
    if (Object.keys(windowsConfig).length === 0) {
      delete config.windows;
    }
  }

  const existingProviders = config.model_providers;
  if (
    existingProviders !== undefined &&
    (typeof existingProviders !== "object" || existingProviders === null || Array.isArray(existingProviders))
  ) {
    throw new Error("The existing model_providers value is not a TOML table; refusing to overwrite it.");
  }

  const providers = { ...(existingProviders as Record<string, unknown> | undefined) };
  if (previousManagedProviderId && previousManagedProviderId !== profile.id && previousManagedProviderId.startsWith("codex-3p-")) {
    delete providers[previousManagedProviderId];
  }
  if (providers[profile.id] !== undefined && previousManagedProviderId !== profile.id) {
    // Do not overwrite a provider that was not created by this tool.
    const existing = providers[profile.id] as Record<string, unknown> | null;
    if (!existing || existing.name !== profile.name || existing.base_url !== getCodexProviderBaseUrl(profile)) {
      throw new Error(`Provider ID "${profile.id}" already exists with different settings. Choose another --provider-id.`);
    }
  }

  const provider = {
    name: profile.name,
    base_url: getCodexProviderBaseUrl(profile),
    wire_api: "responses",
    // The local Chat Completions bridge implements the Codex V2 trigger /
    // compaction-item round trip itself. Direct Responses providers remain on
    // Codex's built-in local summarization path unless separately verified.
    capabilities: {
      remote_compaction: (profile.upstreamApi || "responses") === "chat-completions" ? "v2" : "unsupported"
    },
    supports_websockets: false,
    supports_standalone_web_search: false,
    request_max_retries: 2,
    stream_max_retries: 3,
    stream_idle_timeout_ms: 300000,
    auth: {
      command: "powershell.exe",
      args: [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        helperPath
      ],
      timeout_ms: 15000,
      refresh_interval_ms: 300000,
      cwd: path.dirname(helperPath)
    }
  };

  providers[profile.id] = provider;
  config.model_providers = providers;
  config.model_provider = profile.id;
  config.model = profile.model;
  config.model_reasoning_effort = profile.reasoningEffort;

  // These are Codex root-level model settings, not provider capabilities.
  // Omit "auto" values so Codex can use its own model/provider metadata.
  if (profile.modelContextWindow !== undefined) {
    config.model_context_window = profile.modelContextWindow;
  } else {
    delete config.model_context_window;
  }
  if (profile.modelAutoCompactTokenLimit !== undefined) {
    config.model_auto_compact_token_limit = profile.modelAutoCompactTokenLimit;
  } else {
    delete config.model_auto_compact_token_limit;
  }

  return TOML.stringify(config as never);
}

export async function applyCodexConfig(
  profile: ProviderProfile,
  helperPath: string,
  acceptConfigDrift = false
): Promise<string> {
  const configPath = getCodexConfigPath();
  await mkdir(path.dirname(configPath), { recursive: true });
  await mkdir(getBackupsDir(), { recursive: true });
  await mkdir(getAppHome(), { recursive: true });

  let currentText = "";
  let originalConfigExists = false;
  try {
    currentText = await readFile(configPath, "utf8");
    originalConfigExists = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const existingState = await readState();
  if (existingState && sha256(currentText) !== existingState.appliedConfigSha256 && !acceptConfigDrift) {
    throw new Error(
      "Codex config.toml changed outside Codex 3P Automation since the last apply. Review the file, then run npm start -- reapply --accept-config-drift to back it up and reapply managed provider settings while preserving unrelated settings."
    );
  }

  if (!existingState && originalConfigExists) {
    // Keep an independent, exact backup even before TOML parsing/serialization.
    const initialBackup = path.join(getBackupsDir(), "config-before-first-apply.toml");
    await writeFile(initialBackup, currentText, { encoding: "utf8", flag: "wx", mode: 0o600 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
  }

  const nextText = buildProviderConfig(currentText, profile, helperPath, existingState?.profile.id);
  const original = existingState
    ? {
        originalConfigExists: existingState.originalConfigExists,
        originalConfigBase64: existingState.originalConfigBase64,
        originalCapturedAt: existingState.originalCapturedAt
      }
    : {
        originalConfigExists,
        originalConfigBase64: originalConfigExists ? Buffer.from(currentText, "utf8").toString("base64") : null,
        originalCapturedAt: new Date().toISOString()
      };

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupPath = path.join(getBackupsDir(), `config-before-apply-${stamp}.toml`);
  if (originalConfigExists) {
    await writeFile(backupPath, currentText, { encoding: "utf8", mode: 0o600 });
  } else {
    await writeFile(`${backupPath}.was-absent`, "The config.toml file did not exist before this apply.\n", {
      encoding: "utf8",
      mode: 0o600
    });
  }

  await atomicWrite(configPath, nextText);
  const state: PersistedState = {
    version: 1,
    profile,
    ...original,
    appliedConfigSha256: sha256(nextText),
    lastAppliedAt: new Date().toISOString()
  };
  await atomicWrite(getStatePath(), JSON.stringify(state, null, 2) + "\n");
  return configPath;
}

export async function restoreCodexConfig(force = false): Promise<void> {
  const state = await readState();
  if (!state) {
    throw new Error("No Codex 3P Automation configuration is registered. Nothing to restore.");
  }

  const configPath = getCodexConfigPath();
  let currentText = "";
  try {
    currentText = await readFile(configPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  if (!force && sha256(currentText) !== state.appliedConfigSha256) {
    throw new Error("config.toml has changed since it was applied. Restore was blocked; use restore --force only after reviewing the current file.");
  }

  if (state.originalConfigExists && state.originalConfigBase64 !== null) {
    const originalText = Buffer.from(state.originalConfigBase64, "base64").toString("utf8");
    await atomicWrite(configPath, originalText);
  } else {
    await rm(configPath, { force: true });
  }

  await rm(getStatePath(), { force: true });
}

export async function getPersistedState(): Promise<PersistedState | null> {
  return readState();
}

export async function codexConfigUsesProfile(profile: ProviderProfile): Promise<boolean> {
  try {
    const text = await readFile(getCodexConfigPath(), "utf8");
    const config = parseConfig(text);
    const providers = asConfigRecord(config.model_providers);
    const provider = providers ? asConfigRecord(providers[profile.id]) : null;
    return config.model_provider === profile.id &&
      config.model === profile.model &&
      config.model_context_window === profile.modelContextWindow &&
      config.model_auto_compact_token_limit === profile.modelAutoCompactTokenLimit &&
      provider?.base_url === getCodexProviderBaseUrl(profile);
  } catch {
    return false;
  }
}

export function fingerprintConfigText(text: string): string {
  return sha256(text);
}
