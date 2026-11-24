import { spawn } from "node:child_process";
import { readFile, rm } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { ensureAppDirectories, credentialExists, readApiKey, removeCredential, restoreCredentialFiles, snapshotCredentialFiles, storeApiKey, writeTokenHelper } from "./credentials.js";
import { applyCodexConfig, codexConfigUsesProfile, getPersistedState, restoreCodexConfig } from "./codex-config.js";
import { launchCodexDesktop } from "./desktop.js";
import { getCodexConfigPath, getProxyPidPath } from "./paths.js";
import { getResponsesEndpoint, normalizeBaseUrl, testFunctionCalling, testResponsesConnection, testResponsesStreaming } from "./provider-test.js";
import {
  loadProjectEnvironment,
  resolveModelOption,
  resolveProxyPort,
  resolveUpstreamApi,
  resolveTokenCountOption,
  validateCompactionSettings,
  MODEL_CONTEXT_WINDOW_ENV_VAR,
  MODEL_AUTO_COMPACT_TOKEN_LIMIT_ENV_VAR
} from "./environment.js";
import { testChatCompletionsConnection, testChatCompletionsFunctionCalling, testChatCompletionsStreaming, getChatCompletionsEndpoint } from "./chat-completions-test.js";
import { serveCompatibilityProxy } from "./compatibility-proxy.js";
import type { CliOptions, ProviderProfile, ReasoningEffort } from "./types.js";

const DEFAULT_PROVIDER_NAME = "9Router";
const DEFAULT_PROVIDER_ID = "9router";
const DEFAULT_BASE_URL = "http://localhost:20128/v1";
const DEFAULT_UPSTREAM_API = "chat-completions";
const ALLOWED_EFFORTS: ReasoningEffort[] = ["minimal", "low", "medium", "high", "xhigh"];

function parseArgs(args: string[]): { command: string; options: CliOptions } {
  const command = args[0] || "help";
  const options: CliOptions = {};
  for (let index = 1; index < args.length; index += 1) {
    const current = args[index];
    if (!current?.startsWith("--")) continue;
    const key = current.slice(2);
    const value = args[index + 1];
    if (value && !value.startsWith("--")) {
      options[key] = value;
      index += 1;
    } else {
      options[key] = true;
    }
  }
  return { command, options };
}

function optionString(options: CliOptions, key: string, fallback: string): string {
  const value = options[key];
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function normalizeProviderId(value: string): string {
  const slug = value.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
  if (!slug) throw new Error("Provider ID must contain letters or numbers.");
  const id = slug.startsWith("codex-3p-") ? slug : "codex-3p-" + slug;
  if (id.length > 64) throw new Error("Provider ID must be 64 characters or fewer.");
  return id;
}

function isReasoningEffort(value: string): value is ReasoningEffort {
  return ALLOWED_EFFORTS.includes(value as ReasoningEffort);
}

function isChatMode(profile: ProviderProfile): boolean {
  return (profile.upstreamApi || "responses") === "chat-completions";
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function readProxyHealth(port: number): Promise<Record<string, unknown> | null> {
  try {
    const response = await fetch("http://127.0.0.1:" + String(port) + "/health", {
      signal: AbortSignal.timeout(900),
      headers: { Accept: "application/json" }
    });
    if (!response.ok) return null;
    const payload: unknown = await response.json();
    return payload && typeof payload === "object" && !Array.isArray(payload)
      ? payload as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

async function stopCompatibilityProxy(profile: ProviderProfile): Promise<void> {
  if (!isChatMode(profile)) return;
  const port = profile.proxyPort ?? 8765;
  const health = await readProxyHealth(port);
  if (!health) {
    await rm(getProxyPidPath(), { force: true }).catch(() => undefined);
    return;
  }
  if (health.providerId !== profile.id) {
    throw new Error("The configured proxy port is serving a different provider. Refusing to terminate an unrelated local process.");
  }

  let pid = 0;
  try {
    pid = Number((await readFile(getProxyPidPath(), "utf8")).trim());
  } catch {
    return;
  }
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) {
    await rm(getProxyPidPath(), { force: true }).catch(() => undefined);
    return;
  }

  try {
    process.kill(pid, "SIGTERM");
  } catch {
    // The process may already have exited.
  }
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (!(await readProxyHealth(port))) break;
    await sleep(150);
  }
  await rm(getProxyPidPath(), { force: true }).catch(() => undefined);
}

async function ensureCompatibilityProxy(profile: ProviderProfile): Promise<void> {
  if (!isChatMode(profile)) return;
  const port = profile.proxyPort ?? 8765;
  let health = await readProxyHealth(port);
  if (health) {
    if (health.providerId === profile.id && health.model === profile.model) return;
    if (health.providerId !== profile.id) {
      throw new Error("Port " + String(port) + " is already used by another local service. Change CODEX_PROXY_PORT in .env.");
    }
    await stopCompatibilityProxy(profile);
  }

  const scriptPath = process.argv[1];
  if (!scriptPath || !scriptPath.toLowerCase().endsWith(".js")) {
    throw new Error("The compatibility bridge must be launched from the compiled CLI. Run npm run build, then npm start.");
  }

  const child = spawn(process.execPath, [scriptPath, "proxy-serve"], {
    cwd: process.cwd(),
    detached: true,
    windowsHide: true,
    stdio: "ignore",
    env: { ...process.env }
  });
  child.unref();

  for (let attempt = 0; attempt < 40; attempt += 1) {
    await sleep(200);
    health = await readProxyHealth(port);
    if (health?.providerId === profile.id && health.model === profile.model) return;
    if (health && health.providerId !== profile.id) {
      throw new Error("Port " + String(port) + " became occupied by another local service.");
    }
  }

  throw new Error("Could not start the local Responses compatibility bridge on 127.0.0.1:" +
    String(port) + ". Check whether the port is in use and run npm start -- status.");
}

async function promptLine(question: string, fallback?: string): Promise<string> {
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    const suffix = fallback ? " [" + fallback + "]" : "";
    const value = (await rl.question(question + suffix + ": ")).trim();
    return value || fallback || "";
  } finally {
    rl.close();
  }
}

async function promptSecret(question: string): Promise<string> {
  if (!stdin.isTTY || !stdout.isTTY) {
    throw new Error("API key entry requires an interactive terminal. Do not pass secrets as command-line arguments or environment variables.");
  }

  stdout.write(question + ": ");
  const wasRaw = Boolean(stdin.isRaw);
  stdin.setRawMode(true);
  stdin.resume();
  let value = "";
  try {
    await new Promise<void>((resolve, reject) => {
      const onData = (chunk: Buffer) => {
        for (const byte of chunk) {
          if (byte === 3) {
            cleanup();
            reject(new Error("Credential entry cancelled."));
            return;
          }
          if (byte === 13 || byte === 10) {
            cleanup();
            resolve();
            return;
          }
          if (byte === 8 || byte === 127) {
            value = value.slice(0, -1);
            continue;
          }
          if (byte >= 32 && byte <= 126) value += String.fromCharCode(byte);
        }
      };
      const cleanup = () => stdin.off("data", onData);
      stdin.on("data", onData);
    });
  } finally {
    stdin.setRawMode(wasRaw);
    stdout.write("\n");
  }

  if (!value.trim()) throw new Error("API key cannot be empty.");
  return value.trim();
}

function printHelp(): void {
  stdout.write([
    "Codex 3P Automation",
    "",
    "Commands:",
    "  setup [options]          Configure a custom provider and optionally launch Codex",
    "  status                   Show active profile and local bridge status",
    "  test [--tools]           Test the configured upstream API; --tools repeats function calling",
    "  reapply [--accept-config-drift] Reapply saved provider settings without re-entering the API key",
    "    --accept-config-drift     Back up config.toml and accept edits before reapplying managed settings",
    "  launch                   Start the local bridge if needed, then launch Codex Desktop",
    "  proxy-stop               Stop the managed local compatibility bridge",
    "  restore [--force]        Restore the exact config.toml captured before first apply",
    "  help                     Show this help",
    "",
    "Setup options:",
    "  --name <name>            Provider display name (default: " + DEFAULT_PROVIDER_NAME + ")",
    "  --provider-id <id>       Provider ID suffix (default: " + DEFAULT_PROVIDER_ID + ")",
    "  --base-url <url>         Upstream API base URL (default: " + DEFAULT_BASE_URL + ")",
    "  --model <id>             Upstream model ID (overrides CODEX_MODEL in .env)",
    "  --upstream-api <mode>    responses|chat-completions (default: chat-completions; overrides CODEX_UPSTREAM_API)",
    "  --reasoning <effort>     minimal|low|medium|high|xhigh (default: high)",
    "  --context-window <n|auto> Model context window (for example 256k, 1m, or auto)",
    "  --auto-compact-token-limit <n|auto> Auto-compact threshold (for example 200k or auto)",
    "",
    "Environment:",
    "  CODEX_MODEL              Upstream model ID",
    "  CODEX_UPSTREAM_API       responses or chat-completions (default: chat-completions)",
    "  CODEX_PROXY_PORT         Loopback bridge port (default: 8765)",
    "  CODEX_MODEL_CONTEXT_WINDOW Model context window in tokens, or auto",
    "  CODEX_MODEL_AUTO_COMPACT_TOKEN_LIMIT Auto-compact threshold in tokens, or auto",
    "",
    "Examples:",
    "  npm start -- setup",
    "  npm start -- setup --upstream-api chat-completions",
    "  npm start -- test --tools",
    "  npm start -- proxy-stop",
    "  npm start -- restore",
    "",
    "The Chat Completions mode starts a loopback-only Responses-to-Chat-Completions bridge.",
    "API keys are entered using a masked prompt and encrypted with Windows DPAPI.",
    ""
  ].join("\n"));
}

async function setup(options: CliOptions): Promise<void> {
  if (options["api-key"] !== undefined || options.key !== undefined) {
    throw new Error("API keys must be entered at the masked prompt, not passed as command-line arguments.");
  }
  if (process.platform !== "win32") {
    throw new Error("Setup currently requires Windows 10/11 because credential encryption uses Windows DPAPI.");
  }

  const name = await promptLine("Provider name", optionString(options, "name", DEFAULT_PROVIDER_NAME));
  const providerId = normalizeProviderId(optionString(options, "provider-id", DEFAULT_PROVIDER_ID));
  const baseUrl = normalizeBaseUrl(await promptLine("API base URL", optionString(options, "base-url", DEFAULT_BASE_URL)));
  const modelDefault = resolveModelOption(options, process.env);
  const model = await promptLine("Model ID", modelDefault || undefined);
  if (!model || /\s/.test(model)) {
    throw new Error("Model ID is required and cannot contain whitespace. Set CODEX_MODEL in .env or pass --model <id>.");
  }

  const apiModeDefault = optionString(
    options,
    "upstream-api",
    process.env.CODEX_UPSTREAM_API?.trim() || DEFAULT_UPSTREAM_API
  );
  const upstreamApi = resolveUpstreamApi(await promptLine(
    "Upstream API (responses/chat-completions)",
    apiModeDefault
  ));
  const proxyPort = resolveProxyPort(process.env.CODEX_PROXY_PORT);
  const modelContextWindow = resolveTokenCountOption(
    options, "context-window", process.env, MODEL_CONTEXT_WINDOW_ENV_VAR
  );
  const modelAutoCompactTokenLimit = resolveTokenCountOption(
    options, "auto-compact-token-limit", process.env, MODEL_AUTO_COMPACT_TOKEN_LIMIT_ENV_VAR
  );
  validateCompactionSettings(modelContextWindow, modelAutoCompactTokenLimit);

  const effortInput = optionString(options, "reasoning", "high").toLowerCase();
  if (!isReasoningEffort(effortInput)) {
    throw new Error("Invalid reasoning effort. Choose: " + ALLOWED_EFFORTS.join(", "));
  }

  let apiKey = await promptSecret("Provider API key (input hidden)");
  const profile: ProviderProfile = {
    id: providerId,
    name,
    baseUrl,
    model,
    reasoningEffort: effortInput,
    upstreamApi,
    proxyPort,
    ...(modelContextWindow !== undefined ? { modelContextWindow } : {}),
    ...(modelAutoCompactTokenLimit !== undefined ? { modelAutoCompactTokenLimit } : {}),
    createdAt: new Date().toISOString()
  };

  if (upstreamApi === "chat-completions") {
    const endpoint = getChatCompletionsEndpoint(baseUrl);
    stdout.write("\nTesting Chat Completions " + endpoint + " ...\n");
    const result = await testChatCompletionsConnection(profile, apiKey);
    if (!result.ok) {
      apiKey = "";
      throw new Error("Chat Completions inference test failed: " + result.message + ". No Codex config was changed.");
    }
    stdout.write("Chat Completions: OK (" + result.message + ")\n");

    const streamingResult = await testChatCompletionsStreaming(profile, apiKey);
    if (!streamingResult.ok) {
      apiKey = "";
      throw new Error("Chat Completions streaming test failed: " + streamingResult.message + ". No Codex config was changed.");
    }
    stdout.write("Chat Completions SSE: OK (" + streamingResult.message + ")\n");

    const toolProbe = await testChatCompletionsFunctionCalling(profile, apiKey);
    if (!toolProbe.ok) {
      apiKey = "";
      throw new Error("Chat Completions function-calling test failed: " + toolProbe.message + ". No Codex config was changed.");
    }
    stdout.write("Chat Completions function calling: OK (" + toolProbe.message + ")\n");
  } else {
    stdout.write("\nTesting Responses API " + getResponsesEndpoint(baseUrl) + " ...\n");
    const result = await testResponsesConnection(profile, apiKey);
    if (!result.ok) {
      apiKey = "";
      throw new Error("Provider connection test failed: " + result.message + ". No Codex config was changed.");
    }
    stdout.write("Responses API: OK (" + result.message + ")\n");

    const streamingResult = await testResponsesStreaming(profile, apiKey);
    if (!streamingResult.ok) {
      apiKey = "";
      throw new Error("Responses API streaming test failed: " + streamingResult.message + ". No Codex config was changed.");
    }
    stdout.write("Responses SSE: OK (" + streamingResult.message + ")\n");

    const toolProbe = await testFunctionCalling(profile, apiKey);
    if (!toolProbe.ok) {
      apiKey = "";
      throw new Error("Function-calling compatibility test failed: " + toolProbe.message + ". No Codex config was changed.");
    }
    stdout.write("Function calling: OK (" + toolProbe.message + ")\n");
  }

  await ensureAppDirectories();
  const previousState = await getPersistedState();
  const credentialSnapshot = await snapshotCredentialFiles(profile.id);
  let configPath: string;

  try {
    if (previousState && isChatMode(previousState.profile)) {
      await stopCompatibilityProxy(previousState.profile);
    }
    await storeApiKey(profile.id, apiKey);
    apiKey = "";
    const helperPath = await writeTokenHelper(profile.id);
    configPath = await applyCodexConfig(profile, helperPath);
    await ensureCompatibilityProxy(profile);
  } catch (error) {
    await restoreCredentialFiles(profile.id, credentialSnapshot).catch(() => undefined);
    throw error;
  }

  if (previousState && previousState.profile.id !== profile.id) {
    await removeCredential(previousState.profile.id).catch(() => undefined);
  }

  stdout.write("\nProvider configured successfully.\n");
  stdout.write("Provider    : " + profile.name + " (" + profile.id + ")\n");
  stdout.write("Model       : " + profile.model + "\n");
  stdout.write("Upstream API: " + upstreamApi + "\n");
  stdout.write("Codex API   : " + (upstreamApi === "chat-completions"
    ? "http://127.0.0.1:" + String(proxyPort) + "/v1/responses"
    : getResponsesEndpoint(baseUrl)) + "\n");
  stdout.write("Config      : " + configPath + "\n");
  stdout.write("Credential  : Windows DPAPI (user scoped)\n");

  const launchAnswer = await promptLine("Launch Codex Desktop now? (Y/n)", "Y");
  if (/^(y|yes)$/i.test(launchAnswer)) {
    const launchResult = await launchCodexDesktop();
    stdout.write(launchResult.message + "\n");
  } else {
    stdout.write("Close and reopen Codex Desktop to load the provider configuration. Start a new conversation.\n");
  }
}

async function status(): Promise<void> {
  const state = await getPersistedState();
  if (!state) {
    stdout.write("No provider profile is currently managed by Codex 3P Automation.\n");
    stdout.write("Run npm start -- setup to configure one.\n");
    return;
  }

  const hasCredential = await credentialExists(state.profile.id);
  const configMatches = await codexConfigUsesProfile(state.profile);
  stdout.write("Codex 3P Automation status\n");
  stdout.write("Provider    : " + state.profile.name + " (" + state.profile.id + ")\n");
  stdout.write("Endpoint    : " + state.profile.baseUrl + "\n");
  stdout.write("Model       : " + state.profile.model + "\n");
  stdout.write("Upstream API: " + (state.profile.upstreamApi || "responses") + "\n");
  stdout.write("Compaction  : " + (isChatMode(state.profile) ? "remote proxy-managed V2 (AES-256-GCM state)" : "Codex local summarization fallback") + "\n");
  if (isChatMode(state.profile)) {
    const port = state.profile.proxyPort ?? 8765;
    const health = await readProxyHealth(port);
    stdout.write("Local proxy : " + (health?.providerId === state.profile.id && health.model === state.profile.model
      ? "running at 127.0.0.1:" + String(port)
      : "NOT RUNNING") + "\n");
  }
  stdout.write("Reasoning   : " + state.profile.reasoningEffort + "\n");
  stdout.write("Context win.: " + (state.profile.modelContextWindow === undefined
    ? "Codex/model default (auto)" : state.profile.modelContextWindow.toLocaleString("en-US")) + "\n");
  stdout.write("Auto-compact: " + (state.profile.modelAutoCompactTokenLimit === undefined
    ? "Codex/model default (auto)" : state.profile.modelAutoCompactTokenLimit.toLocaleString("en-US")) + "\n");
  stdout.write("Credential  : " + (hasCredential ? "present (encrypted)" : "MISSING") + "\n");
  stdout.write("Config      : " + (configMatches ? "matches active profile" : "does not match active profile") + "\n");
  stdout.write("Applied     : " + state.lastAppliedAt + "\n");
  stdout.write("Path        : " + getCodexConfigPath() + "\n");
  if (!hasCredential || !configMatches) {
    stdout.write("Review config.toml or run setup again before opening a new Codex conversation.\n");
    process.exitCode = 1;
  }
}

async function test(options: CliOptions): Promise<void> {
  const state = await getPersistedState();
  if (!state) throw new Error("No active provider profile. Run setup first.");
  const apiKey = await readApiKey(state.profile.id);
  let failed = false;

  if (isChatMode(state.profile)) {
    const result = await testChatCompletionsConnection(state.profile, apiKey);
    const streamingResult = await testChatCompletionsStreaming(state.profile, apiKey);
    stdout.write("Chat Completions: " + (result.ok ? "OK" : "FAILED") + "\n");
    stdout.write("Endpoint: " + result.endpoint + "\n");
    stdout.write("Model: " + state.profile.model + "\n");
    stdout.write(result.message + "\n");
    stdout.write("Chat Completions SSE: " + (streamingResult.ok ? "OK" : "FAILED") + "\n");
    stdout.write(streamingResult.message + "\n");
    if (!result.ok || !streamingResult.ok) failed = true;

    if (options.tools === true) {
      const toolResult = await testChatCompletionsFunctionCalling(state.profile, apiKey);
      stdout.write("Chat Completions function calling: " + (toolResult.ok ? "OK" : "FAILED") + "\n");
      stdout.write(toolResult.message + "\n");
      if (!toolResult.ok) failed = true;
    }
  } else {
    const result = await testResponsesConnection(state.profile, apiKey);
    const streamingResult = await testResponsesStreaming(state.profile, apiKey);
    stdout.write("Responses API: " + (result.ok ? "OK" : "FAILED") + "\n");
    stdout.write("Endpoint: " + result.endpoint + "\n");
    stdout.write("Model: " + result.model + "\n");
    stdout.write("Result: " + result.message + "\n");
    if (result.outputText) stdout.write("Output: " + result.outputText.replace(/\r?\n/g, " ").slice(0, 160) + "\n");
    stdout.write("Responses SSE: " + (streamingResult.ok ? "OK" : "FAILED") + "\n");
    stdout.write(streamingResult.message + "\n");
    if (!streamingResult.ok && streamingResult.eventTypes.length > 0) {
      stdout.write("Events observed: " + streamingResult.eventTypes.join(", ") + "\n");
    }
    if (!result.ok || !streamingResult.ok) failed = true;

    if (options.tools === true) {
      const toolResult = await testFunctionCalling(state.profile, apiKey);
      stdout.write("Function calling: " + (toolResult.ok ? "OK" : "FAILED") + "\n");
      stdout.write(toolResult.message + "\n");
      if (!toolResult.ok) failed = true;
    }
  }

  if (failed) process.exitCode = 1;
}

async function restore(force: boolean): Promise<void> {
  const state = await getPersistedState();
  if (!state) {
    stdout.write("No managed provider config to restore.\n");
    return;
  }
  if (isChatMode(state.profile)) await stopCompatibilityProxy(state.profile);
  await restoreCodexConfig(force);
  await removeCredential(state.profile.id);
  stdout.write("Original Codex config restored. Managed provider credential, token helper, and local proxy stopped.\n");
}

async function reapplyConfig(acceptConfigDrift: boolean): Promise<void> {
  const state = await getPersistedState();
  if (!state) {
    throw new Error("No saved provider profile. Run npm start -- setup first.");
  }
  if (!(await credentialExists(state.profile.id))) {
    throw new Error("The saved provider credential is missing. Run npm start -- setup to enter the API key again.");
  }

  const modelContextWindow = resolveTokenCountOption(
    {}, "context-window", process.env, MODEL_CONTEXT_WINDOW_ENV_VAR, state.profile.modelContextWindow
  );
  const modelAutoCompactTokenLimit = resolveTokenCountOption(
    {}, "auto-compact-token-limit", process.env, MODEL_AUTO_COMPACT_TOKEN_LIMIT_ENV_VAR,
    state.profile.modelAutoCompactTokenLimit
  );
  validateCompactionSettings(modelContextWindow, modelAutoCompactTokenLimit);
  const {
    modelContextWindow: _previousContextWindow,
    modelAutoCompactTokenLimit: _previousAutoCompactLimit,
    ...savedProfile
  } = state.profile;
  const profile: ProviderProfile = {
    ...savedProfile,
    ...(modelContextWindow !== undefined ? { modelContextWindow } : {}),
    ...(modelAutoCompactTokenLimit !== undefined ? { modelAutoCompactTokenLimit } : {})
  };

  await ensureAppDirectories();
  // Keep the existing DPAPI-encrypted credential; only refresh the helper/config.
  const helperPath = await writeTokenHelper(profile.id);
  await ensureCompatibilityProxy(profile);
  const configPath = await applyCodexConfig(profile, helperPath, acceptConfigDrift);

  stdout.write("Saved Codex provider configuration reapplied.\n");
  if (acceptConfigDrift) {
    stdout.write("Config drift accepted: current config.toml was backed up before managed provider settings were reapplied.\n");
  }
  stdout.write("Config      : " + configPath + "\n");
  stdout.write("Compaction  : " + (isChatMode(profile) ? "remote proxy-managed V2" : "Codex local summarization fallback") + "\n");
  stdout.write("Context win.: " + (profile.modelContextWindow ?? "Codex/model default (auto)") + "\n");
  stdout.write("Auto-compact: " + (profile.modelAutoCompactTokenLimit ?? "Codex/model default (auto)") + "\n");
  stdout.write("Next step   : Close and reopen Codex Desktop, then start a new conversation.\n");
}

async function serveProxyCommand(): Promise<void> {
  const state = await getPersistedState();
  if (!state || !isChatMode(state.profile)) {
    throw new Error("No active Chat Completions profile is configured. Run setup with CODEX_UPSTREAM_API=chat-completions first.");
  }
  await serveCompatibilityProxy(state.profile, state.profile.proxyPort ?? 8765);
}

async function main(): Promise<void> {
  loadProjectEnvironment();
  const args = process.argv.slice(2);
  if (args.length === 0) {
    const state = await getPersistedState();
    if (!state) {
      stdout.write("First run detected. Starting provider setup...\n");
      await setup({});
      return;
    }

    const hasCredential = await credentialExists(state.profile.id);
    const configMatches = await codexConfigUsesProfile(state.profile);
    if (!hasCredential || !configMatches) {
      throw new Error("The saved provider is incomplete or config.toml has drifted. Run npm start -- status, then repair with npm start -- setup or restore.");
    }

    await ensureCompatibilityProxy(state.profile);
    stdout.write("Using " + state.profile.name + " / " + state.profile.model + ". Launching Codex Desktop...\n");
    const launchResult = await launchCodexDesktop();
    stdout.write(launchResult.message + "\n");
    if (!launchResult.launched) process.exitCode = 1;
    return;
  }

  const { command, options } = parseArgs(args);
  switch (command) {
    case "setup":
      await setup(options);
      break;
    case "status":
      await status();
      break;
    case "test":
      await test(options);
      break;
    case "reapply":
      await reapplyConfig(options["accept-config-drift"] === true);
      break;
    case "launch": {
      const state = await getPersistedState();
      if (state) await ensureCompatibilityProxy(state.profile);
      const result = await launchCodexDesktop();
      stdout.write(result.message + "\n");
      if (!result.launched) process.exitCode = 1;
      break;
    }
    case "proxy-serve":
      await serveProxyCommand();
      break;
    case "proxy-stop": {
      const state = await getPersistedState();
      if (state) await stopCompatibilityProxy(state.profile);
      stdout.write("Managed local compatibility proxy stopped (when one was running).\n");
      break;
    }
    case "restore":
      await restore(options.force === true);
      break;
    case "help":
    case "--help":
    case "-h":
      printHelp();
      break;
    default:
      printHelp();
      throw new Error("Unknown command: " + command);
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "Unknown error.";
  process.stderr.write("Error: " + message + "\n");
  process.exitCode = 1;
});
