import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadProjectEnvironment, MODEL_ENV_VAR, parseTokenCount, resolveModelOption, resolveTokenCountOption, resolveUpstreamApi, validateCompactionSettings } from "../src/environment.js";

const originalModel = process.env[MODEL_ENV_VAR];

afterEach(() => {
  if (originalModel === undefined) {
    delete process.env[MODEL_ENV_VAR];
  } else {
    process.env[MODEL_ENV_VAR] = originalModel;
  }
});

describe("model environment configuration", () => {
  it("defaults the 9Router setup to Chat Completions while allowing an explicit Responses override", () => {
    expect(resolveUpstreamApi(undefined)).toBe("chat-completions");
    expect(resolveUpstreamApi("responses")).toBe("responses");
  });
  it("prefers an explicit CLI model over CODEX_MODEL", () => {
    expect(resolveModelOption({ model: "provider/model-from-cli" }, {
      CODEX_MODEL: "provider/model-from-env"
    })).toBe("provider/model-from-cli");
  });

  it("uses CODEX_MODEL when no CLI override is provided", () => {
    expect(resolveModelOption({}, {
      CODEX_MODEL: "  provider/model-from-env  "
    })).toBe("provider/model-from-env");
  });

  it("returns an empty value when neither CLI nor environment specifies a model", () => {
    expect(resolveModelOption({}, {})).toBe("");
  });

  it("loads CODEX_MODEL from a project .env file", () => {
    const directory = mkdtempSync(join(tmpdir(), "codex-3p-env-"));
    try {
      writeFileSync(join(directory, ".env"), "CODEX_MODEL=stealth/crouton-alpha\n");
      delete process.env[MODEL_ENV_VAR];

      loadProjectEnvironment(directory);

      expect(process.env[MODEL_ENV_VAR]).toBe("stealth/crouton-alpha");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});


describe("Codex context token settings", () => {
  it("parses plain numbers and k/m suffixes", () => {
    expect(parseTokenCount("1000000", "test")).toBe(1_000_000);
    expect(parseTokenCount("1m", "test")).toBe(1_000_000);
    expect(parseTokenCount("900k", "test")).toBe(900_000);
    expect(parseTokenCount("1.5m", "test")).toBe(1_500_000);
  });

  it("allows auto to defer to Codex model/provider defaults", () => {
    expect(parseTokenCount("auto", "test")).toBeUndefined();
  });

  it("prefers CLI token overrides to environment and fallback values", () => {
    expect(resolveTokenCountOption(
      { "context-window": "256k" },
      "context-window",
      { CODEX_MODEL_CONTEXT_WINDOW: "1m" },
      "CODEX_MODEL_CONTEXT_WINDOW"
    )).toBe(256_000);
  });

  it("uses environment values and leaves unspecified settings unset for Codex metadata", () => {
    expect(resolveTokenCountOption(
      {},
      "context-window",
      { CODEX_MODEL_CONTEXT_WINDOW: "512k" },
      "CODEX_MODEL_CONTEXT_WINDOW"
    )).toBe(512_000);
    expect(resolveTokenCountOption(
      {},
      "context-window",
      {},
      "CODEX_MODEL_CONTEXT_WINDOW"
    )).toBeUndefined();
  });

  it("uses the saved profile as fallback when no environment override is provided", () => {
    expect(resolveTokenCountOption(
      {},
      "context-window",
      {},
      "CODEX_MODEL_CONTEXT_WINDOW",
      256_000
    )).toBe(256_000);
    expect(resolveTokenCountOption(
      {},
      "context-window",
      { CODEX_MODEL_CONTEXT_WINDOW: "auto" },
      "CODEX_MODEL_CONTEXT_WINDOW",
      256_000
    )).toBeUndefined();
  });

  it("rejects an auto-compact threshold at or above the known context window", () => {
    expect(() => validateCompactionSettings(128_000, 128_000)).toThrow(/lower than/);
    expect(() => validateCompactionSettings(128_000, 120_000)).not.toThrow();
    expect(() => validateCompactionSettings(undefined, 200_000)).not.toThrow();
  });

  it("rejects zero, malformed, and unsafe token values", () => {
    expect(() => parseTokenCount("0", "test")).toThrow(/positive/);
    expect(() => parseTokenCount("1gb", "test")).toThrow(/positive token count/);
    expect(() => parseTokenCount("999999999999999999999m", "test")).toThrow(/safe integer/);
  });
});
