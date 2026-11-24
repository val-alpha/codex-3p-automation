import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import TOML from "@iarna/toml";
import { applyCodexConfig, buildProviderConfig } from "../src/codex-config.js";
import { getBackupsDir, getCodexConfigPath, getStatePath } from "../src/paths.js";
import type { ProviderProfile } from "../src/types.js";

const profile: ProviderProfile = {
  id: "codex-3p-openrouter",
  name: "OpenRouter",
  baseUrl: "https://openrouter.ai/api/v1",
  model: "openai/gpt-6-sol",
  reasoningEffort: "high",
  createdAt: "2026-11-05T00:00:00.000Z"
};

describe("Codex custom provider config", () => {
  it("merges provider and sets default model without embedding credentials", () => {
    const original = 'approval_policy = "on-request"\nmodel = "old-model"\n';
    const result = buildProviderConfig(original, profile, "C:\\Users\\test\\helper.ps1");
    const parsed = TOML.parse(result) as Record<string, any>;

    expect(parsed.approval_policy).toBe("on-request");
    expect(parsed.model_provider).toBe(profile.id);
    expect(parsed.model).toBe(profile.model);
    expect(parsed.model_reasoning_effort).toBe("high");
    expect(parsed.model_providers[profile.id].wire_api).toBe("responses");
    expect(parsed.model_providers[profile.id].capabilities.remote_compaction).toBe("unsupported");
    expect(parsed.model_providers[profile.id].base_url).toBe(profile.baseUrl);
    expect(parsed.model_providers[profile.id].auth.command).toBe("powershell.exe");
    expect(parsed.model_providers[profile.id].auth.args).toContain("C:\\Users\\test\\helper.ps1");
    expect(parsed.model_providers[profile.id].requires_openai_auth).toBeUndefined();
    expect(result).not.toContain("OPENROUTER_API_KEY");
    expect(result).not.toContain("sk-or-");
  });

  it("writes explicit context and auto-compact limits as root-level Codex settings", () => {
    const configured: ProviderProfile = {
      ...profile,
      modelContextWindow: 256_000,
      modelAutoCompactTokenLimit: 210_000
    };
    const output = buildProviderConfig("", configured, "C:\\helper.ps1");
    const parsed = TOML.parse(output) as Record<string, any>;
    expect(parsed.model_context_window).toBe(256_000);
    expect(parsed.model_auto_compact_token_limit).toBe(210_000);
    expect(parsed.model_providers[configured.id].model_context_window).toBeUndefined();
  });

  it("omits token limits when set to auto rather than inventing a context size", () => {
    const original = "model_context_window = 512000\nmodel_auto_compact_token_limit = 400000\n";
    const parsed = TOML.parse(buildProviderConfig(original, profile, "C:\\helper.ps1")) as Record<string, any>;
    expect(parsed.model_context_window).toBeUndefined();
    expect(parsed.model_auto_compact_token_limit).toBeUndefined();
  });

  it("routes Chat Completions profiles through the loopback Responses bridge", () => {
    const chatProfile: ProviderProfile = {
      ...profile,
      upstreamApi: "chat-completions",
      proxyPort: 9876
    };
    const output = buildProviderConfig("", chatProfile, "C:\\helper.ps1");
    const parsed = TOML.parse(output) as Record<string, any>;
    expect(parsed.model_providers[chatProfile.id].wire_api).toBe("responses");
    expect(parsed.model_providers[chatProfile.id].capabilities.remote_compaction).toBe("v2");
    expect(parsed.model_providers[chatProfile.id].base_url).toBe("http://127.0.0.1:9876/v1");
    expect(parsed.model).toBe(chatProfile.model);
  });

  it("preserves unrelated provider entries", () => {
    const original = [
      '[model_providers.local]',
      'name = "Local"',
      'base_url = "http://localhost:11434/v1"',
      '',
      'model = "local-model"',
      ''
    ].join("\n");
    const parsed = TOML.parse(buildProviderConfig(original, profile, "C:\\helper.ps1")) as Record<string, any>;

    expect(parsed.model_providers.local.name).toBe("Local");
    expect(parsed.model_providers[profile.id].name).toBe("OpenRouter");
  });

  it("removes misplaced model settings from windows while preserving Windows sandbox settings", () => {
    const original = [
      '[windows]',
      'sandbox = "elevated"',
      'model = "incorrect-nested-model"',
      'model_provider = "incorrect-nested-provider"',
      ''
    ].join("\n");

    const parsed = TOML.parse(buildProviderConfig(original, profile, "C:\\helper.ps1")) as Record<string, any>;

    expect(parsed.model).toBe(profile.model);
    expect(parsed.model_provider).toBe(profile.id);
    expect(parsed.windows).toEqual({ sandbox: "elevated" });
  });

  it("refuses to overwrite a conflicting provider ID", () => {
    const original = [
      '[model_providers."codex-3p-openrouter"]',
      'name = "Different provider"',
      'base_url = "https://different.example/v1"',
      ''
    ].join("\n");

    expect(() => buildProviderConfig(original, profile, "C:\\helper.ps1")).toThrow(/already exists/);
  });
  it("requires explicit drift acceptance, backs up edits, and reapplies only managed settings", async () => {
    const temp = await mkdtemp(join(tmpdir(), "codex-3p-reapply-"));
    const previousCodexHome = process.env.CODEX_HOME;
    const previousLocalAppData = process.env.LOCALAPPDATA;

    try {
      process.env.CODEX_HOME = join(temp, "codex");
      process.env.LOCALAPPDATA = join(temp, "local");

      const configPath = getCodexConfigPath();
      await mkdir(join(temp, "codex"), { recursive: true });
      const originalText = 'approval_policy = "on-request"\n';
      await writeFile(configPath, originalText, "utf8");

      await applyCodexConfig(profile, "C:\\helper.ps1");
      const originalState = JSON.parse(await readFile(getStatePath(), "utf8")) as Record<string, unknown>;

      const currentText = await readFile(configPath, "utf8");
      const editedConfig = TOML.parse(currentText) as Record<string, any>;
      editedConfig.model = "gpt-5.6-sol";
      editedConfig.model_reasoning_effort = "low";
      const driftedText = TOML.stringify(editedConfig as never);
      await writeFile(configPath, driftedText, "utf8");

      await expect(applyCodexConfig(profile, "C:\\helper.ps1")).rejects.toThrow(/reapply --accept-config-drift/);
      await expect(readFile(configPath, "utf8")).resolves.toBe(driftedText);

      await applyCodexConfig(profile, "C:\\helper.ps1", true);

      const finalConfig = TOML.parse(await readFile(configPath, "utf8")) as Record<string, any>;
      expect(finalConfig.model).toBe(profile.model);
      expect(finalConfig.model_provider).toBe(profile.id);
      expect(finalConfig.model_reasoning_effort).toBe(profile.reasoningEffort);
      expect(finalConfig.approval_policy).toBe("on-request");

      const nextState = JSON.parse(await readFile(getStatePath(), "utf8")) as Record<string, unknown>;
      expect(nextState.originalConfigBase64).toBe(originalState.originalConfigBase64);

      const backups = await readdir(getBackupsDir());
      const timestampedBackups = backups.filter((name) => name.startsWith("config-before-apply-") && name.endsWith(".toml"));
      const backupContents = await Promise.all(timestampedBackups.map((name) =>
        readFile(join(getBackupsDir(), name), "utf8")
      ));
      expect(backupContents).toContain(driftedText);
    } finally {
      if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousCodexHome;
      if (previousLocalAppData === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = previousLocalAppData;
      await rm(temp, { recursive: true, force: true });
    }
  });

});
