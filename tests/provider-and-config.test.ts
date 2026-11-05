import { describe, expect, it } from "vitest";
import TOML from "@iarna/toml";
import { buildProviderConfig } from "../src/codex-config.js";
import { getResponsesEndpoint, normalizeBaseUrl } from "../src/provider-test.js";
import type { ProviderProfile } from "../src/types.js";

const profile: ProviderProfile = {
  id: "codex-3p-openrouter",
  name: "OpenRouter",
  baseUrl: "https://openrouter.ai/api/v1",
  model: "openai/gpt-6-sol",
  reasoningEffort: "high",
  createdAt: "2026-11-05T00:00:00.000Z"
};

describe("provider URL handling", () => {
  it("normalizes trailing slashes", () => {
    expect(normalizeBaseUrl(" https://openrouter.ai/api/v1/// ")).toBe("https://openrouter.ai/api/v1");
  });

  it("builds the Responses endpoint", () => {
    expect(getResponsesEndpoint("https://openrouter.ai/api/v1")).toBe("https://openrouter.ai/api/v1/responses");
  });

  it("does not append responses twice", () => {
    expect(getResponsesEndpoint("https://gateway.example/v1/responses")).toBe("https://gateway.example/v1/responses");
  });

  it("allows local HTTP endpoints for development", () => {
    expect(normalizeBaseUrl("http://127.0.0.1:4000/v1")).toBe("http://127.0.0.1:4000/v1");
  });

  it("rejects non-local HTTP endpoints", () => {
    expect(() => normalizeBaseUrl("http://gateway.example/v1")).toThrow(/HTTPS/);
  });

  it("rejects credentials and query strings in the URL", () => {
    expect(() => normalizeBaseUrl("https://user:password@gateway.example/v1")).toThrow(/credentials/);
    expect(() => normalizeBaseUrl("https://gateway.example/v1?api_key=secret")).toThrow(/credentials/);
  });
});

describe("Codex provider configuration", () => {
  it("writes a Responses provider and preserves unrelated settings", () => {
    const input = 'approval_policy = "on-request"\nsandbox_mode = "workspace-write"\n';
    const output = buildProviderConfig(
      input,
      profile,
      "C:\\Users\\Example\\AppData\\Local\\Codex3PAutomation\\helpers\\codex-3p-openrouter-token.ps1"
    );
    const parsed = TOML.parse(output) as Record<string, unknown>;
    const providers = parsed.model_providers as Record<string, Record<string, unknown>>;
    const provider = providers[profile.id];
    const auth = provider?.auth as Record<string, unknown>;

    expect(parsed.approval_policy).toBe("on-request");
    expect(parsed.sandbox_mode).toBe("workspace-write");
    expect(parsed.model_provider).toBe(profile.id);
    expect(parsed.model).toBe(profile.model);
    expect(parsed.model_reasoning_effort).toBe("high");
    expect(provider?.wire_api).toBe("responses");
    expect(provider?.base_url).toBe(profile.baseUrl);
    expect(provider?.supports_websockets).toBe(false);
    expect(auth?.command).toBe("powershell.exe");
    expect(auth?.args).toContain("-File");
    expect(output).not.toContain("api_key");
  });

  it("refuses to overwrite a conflicting user-defined provider ID", () => {
    const input = [
      "[model_providers.codex-3p-openrouter]",
      'name = "Someone else"',
      'base_url = "https://other.example/v1"',
      ""
    ].join("\n");
    expect(() => buildProviderConfig(input, profile, "C:\\token.ps1")).toThrow(/already exists/);
  });

  it("removes a previous managed provider when switching profiles", () => {
    const input = [
      'model_provider = "codex-3p-old"',
      '[model_providers.codex-3p-old]',
      'name = "Old"',
      'base_url = "https://old.example/v1"',
      ""
    ].join("\n");
    const output = buildProviderConfig(input, profile, "C:\\token.ps1", "codex-3p-old");
    const parsed = TOML.parse(output) as Record<string, unknown>;
    const providers = parsed.model_providers as Record<string, unknown>;
    expect(providers["codex-3p-old"]).toBeUndefined();
    expect(parsed.model_provider).toBe(profile.id);
  });
});
