import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadProjectEnvironment, MODEL_ENV_VAR, resolveModelOption } from "../src/environment.js";

const originalModel = process.env[MODEL_ENV_VAR];

afterEach(() => {
  if (originalModel === undefined) {
    delete process.env[MODEL_ENV_VAR];
  } else {
    process.env[MODEL_ENV_VAR] = originalModel;
  }
});

describe("model environment configuration", () => {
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
