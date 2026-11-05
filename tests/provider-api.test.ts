import { afterEach, describe, expect, it, vi } from "vitest";
import {
  testFunctionCalling,
  testResponsesConnection,
  testResponsesStreaming
} from "../src/provider-test.js";
import type { ProviderProfile } from "../src/types.js";

const profile: ProviderProfile = {
  id: "codex-3p-openrouter",
  name: "OpenRouter",
  baseUrl: "https://openrouter.ai/api/v1",
  model: "openai/gpt-6-sol",
  reasoningEffort: "high",
  createdAt: "2026-11-05T00:00:00.000Z"
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Responses API compatibility probes", () => {
  it("validates non-streaming inference and preserves the HTTP status", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      id: "resp_test",
      output_text: "OK",
      output: []
    }), {
      status: 201,
      headers: { "content-type": "application/json" }
    }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await testResponsesConnection(profile, "test-token");

    expect(result.ok).toBe(true);
    expect(result.status).toBe(201);
    expect(result.outputText).toBe("OK");
    expect(fetchMock).toHaveBeenCalledOnce();
    const request = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(request.headers).toMatchObject({ Authorization: "Bearer test-token" });
    expect(String(request.body)).toContain('"store":false');
  });

  it("requires the configured function_call item from the provider", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      output: [{
        type: "function_call",
        name: "codex_3p_automation_probe",
        arguments: "{\"ok\":true}"
      }]
    }), {
      status: 200,
      headers: { "content-type": "application/json" }
    }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await testFunctionCalling(profile, "test-token");

    expect(result.ok).toBe(true);
    expect(result.message).toMatch(/function_call/);
  });

  it("validates the Responses API SSE lifecycle", async () => {
    const body = [
      "event: response.output_text.delta",
      'data: {"type":"response.output_text.delta","delta":"OK"}',
      "",
      "event: response.completed",
      'data: {"type":"response.completed","response":{"status":"completed"}}',
      "",
      ""
    ].join("\n");
    const fetchMock = vi.fn().mockResolvedValue(new Response(body, {
      status: 200,
      headers: { "content-type": "text/event-stream; charset=utf-8" }
    }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await testResponsesStreaming(profile, "test-token");

    expect(result.ok).toBe(true);
    expect(result.eventTypes).toContain("response.output_text.delta");
    expect(result.eventTypes).toContain("response.completed");
  });

  it("reports provider HTTP failures without exposing an Authorization bearer value", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      error: { message: "Invalid token. Bearer very-secret-token" }
    }), {
      status: 401,
      headers: { "content-type": "application/json" }
    }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await testResponsesConnection(profile, "very-secret-token");

    expect(result.ok).toBe(false);
    expect(result.message).toContain("Bearer [REDACTED]");
    expect(result.message).not.toContain("very-secret-token");
  });
});
