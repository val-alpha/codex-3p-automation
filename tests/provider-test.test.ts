import { describe, expect, it } from "vitest";
import { getResponsesEndpoint, normalizeBaseUrl } from "../src/provider-test.js";

describe("provider URL validation", () => {
  it("normalizes trailing slashes", () => {
    expect(normalizeBaseUrl("https://openrouter.ai/api/v1///")).toBe("https://openrouter.ai/api/v1");
  });

  it("builds the Responses API endpoint", () => {
    expect(getResponsesEndpoint("https://openrouter.ai/api/v1")).toBe("https://openrouter.ai/api/v1/responses");
  });

  it("strips a pasted Responses endpoint suffix for Codex base_url", () => {
    expect(normalizeBaseUrl("https://openrouter.ai/api/v1/responses")).toBe("https://openrouter.ai/api/v1");
  });

  it("does not append /responses twice", () => {
    expect(getResponsesEndpoint("https://example.com/v1/responses")).toBe("https://example.com/v1/responses");
  });

  it("allows local HTTP development endpoints", () => {
    expect(normalizeBaseUrl("http://localhost:8080/v1")).toBe("http://localhost:8080/v1");
    expect(normalizeBaseUrl("http://127.0.0.1:8080/v1")).toBe("http://127.0.0.1:8080/v1");
    expect(normalizeBaseUrl("http://[::1]:8080/v1")).toBe("http://[::1]:8080/v1");
  });

  it("rejects plaintext HTTP on non-local endpoints", () => {
    expect(() => normalizeBaseUrl("http://api.example.com/v1")).toThrow(/HTTPS/);
  });

  it("rejects credentials, query strings, and fragments in base URLs", () => {
    expect(() => normalizeBaseUrl("https://user:password@example.com/v1")).toThrow(/credentials/);
    expect(() => normalizeBaseUrl("https://example.com/v1?key=secret")).toThrow(/query/);
    expect(() => normalizeBaseUrl("https://example.com/v1#fragment")).toThrow(/query/);
  });

  it("rejects malformed absolute URLs", () => {
    expect(() => normalizeBaseUrl("not-a-url")).toThrow(/absolute URL/);
  });
});
