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
  model: "stealth/crouton-alpha",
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
    expect(String(request.body)).toContain('"max_output_tokens":256');
    expect(String(request.body)).toContain('"reasoning":{"effort":"minimal"}');
  });

  it("does not treat an empty HTTP 200 response as successful inference", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
      id: "resp_empty",
      status: "completed",
      output: []
    }), {
      status: 200,
      headers: { "content-type": "application/json" }
    })));

    const result = await testResponsesConnection(profile, "test-token");

    expect(result.ok).toBe(false);
    expect(result.message).toContain("no assistant text");
    expect(result.message).toContain("status=completed");
    expect(result.message).toContain("max_output_tokens=256");
    expect(result.message).toContain("reasoning effort=minimal");
  });

  it("diagnoses reasoning tokens consuming the entire output budget", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
      id: "resp_incomplete",
      status: "incomplete",
      incomplete_details: { reason: "max_output_tokens" },
      output: [{ type: "reasoning", summary: [] }],
      usage: {
        output_tokens: 128,
        output_tokens_details: { reasoning_tokens: 128 }
      }
    }), {
      status: 200,
      headers: { "content-type": "application/json" }
    })));

    const result = await testResponsesConnection(profile, "test-token");

    expect(result.ok).toBe(false);
    expect(result.message).toContain("incomplete reason=max_output_tokens");
    expect(result.message).toContain("output tokens=128");
    expect(result.message).toContain("reasoning tokens=128");
  });

  it("extracts text from a nested response object", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
      response: {
        status: "completed",
        output: [{ type: "message", content: [{ type: "output_text", text: "OK" }] }]
      }
    }), {
      status: 200,
      headers: { "content-type": "application/json" }
    })));

    const result = await testResponsesConnection(profile, "test-token");
    expect(result.ok).toBe(true);
    expect(result.outputText).toBe("OK");
  });

  it("uses the Responses API default tool choice without strict mode and validates arguments", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      status: "completed",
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
    expect(result.message).toMatch(/valid Responses API function_call/);
    const request = fetchMock.mock.calls[0]?.[1] as RequestInit;
    const body = JSON.parse(String(request.body)) as Record<string, unknown>;
    expect(body.tool_choice).toBeUndefined();
    expect(body.tools).toEqual([expect.objectContaining({
      type: "function",
      name: "codex_3p_automation_probe"
    })]);
    expect(JSON.stringify(body.tools)).not.toContain('"strict"');
    expect(JSON.stringify(body.tools)).not.toContain('"additionalProperties"');
  });

  it("rejects a function_call whose arguments do not satisfy the probe", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
      output: [{
        type: "function_call",
        name: "codex_3p_automation_probe",
        arguments: "{\"ok\":false}"
      }]
    }), {
      status: 200,
      headers: { "content-type": "application/json" }
    })));

    const result = await testFunctionCalling(profile, "test-token");
    expect(result.ok).toBe(false);
    expect(result.message).toContain("ok=true");
  });

  it("validates the Responses API SSE lifecycle", async () => {
    const body = [
      "event: response.output_text.delta",
      'data: {"type":"response.output_text.delta","delta":"OK"}',
      "",
      "event: response.completed",
      'data: {"type":"response.completed","response":{"status":"completed","output_text":"OK"}}',
      "",
      ""
    ].join("\n");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body, {
      status: 200,
      headers: { "content-type": "text/event-stream; charset=utf-8" }
    })));

    const result = await testResponsesStreaming(profile, "test-token");

    expect(result.ok).toBe(true);
    expect(result.eventTypes).toContain("response.output_text.delta");
    expect(result.eventTypes).toContain("response.completed");
  });

  it("uses the SSE event field when the JSON payload omits type and accepts CRLF", async () => {
    const body = [
      "event: response.output_text.delta\r",
      'data: {"delta":"OK"}\r',
      "\r",
      "event: response.completed\r",
      'data: {"response":{"status":"completed","output_text":"OK"}}'
    ].join("\n");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body, {
      status: 200,
      headers: { "content-type": "text/event-stream" }
    })));

    const result = await testResponsesStreaming(profile, "test-token");

    expect(result.ok).toBe(true);
    expect(result.eventTypes).toContain("response.completed");
  });

  it("accepts a [DONE] terminator only after assistant text was received", async () => {
    const body = [
      "event: response.output_text.delta",
      'data: {"delta":"OK"}',
      "",
      "data: [DONE]",
      "",
      ""
    ].join("\n");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body, {
      status: 200,
      headers: { "content-type": "text/event-stream" }
    })));

    const result = await testResponsesStreaming(profile, "test-token");

    expect(result.ok).toBe(true);
    expect(result.message).toContain("[DONE]");
  });

  it("does not accept [DONE] when no assistant text was streamed", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("data: [DONE]\n\n", {
      status: 200,
      headers: { "content-type": "text/event-stream" }
    })));

    const result = await testResponsesStreaming(profile, "test-token");

    expect(result.ok).toBe(false);
    expect(result.message).toContain("terminal event");
  });

  it("reports response.failed and preserves event diagnostics", async () => {
    const body = [
      "event: response.failed",
      'data: {"type":"response.failed","response":{"status":"failed"}}',
      "",
      ""
    ].join("\n");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body, {
      status: 200,
      headers: { "content-type": "text/event-stream" }
    })));

    const result = await testResponsesStreaming(profile, "test-token");

    expect(result.ok).toBe(false);
    expect(result.message).toContain("response.failed");
    expect(result.eventTypes).toContain("response.failed");
  });

  it("reports response.incomplete reason in streaming diagnostics", async () => {
    const body = [
      "event: response.incomplete",
      'data: {"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"}}}',
      "",
      ""
    ].join("\n");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body, {
      status: 200,
      headers: { "content-type": "text/event-stream" }
    })));

    const result = await testResponsesStreaming(profile, "test-token");

    expect(result.ok).toBe(false);
    expect(result.message).toContain("reason: max_output_tokens");
  });

  it("preserves OpenRouter upstream error details while redacting credentials", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
      error: {
        message: "Provider returned error",
        code: 400,
        metadata: {
          provider_name: "Stealth",
          raw: JSON.stringify({
            error: {
              message: "Unsupported strict function schema; token=sk-or-v1-secret-value",
              type: "invalid_request_error",
              param: "tools"
            }
          })
        }
      }
    }), {
      status: 400,
      headers: { "content-type": "application/json" }
    })));

    const result = await testFunctionCalling(profile, "test-token");
    expect(result.ok).toBe(false);
    expect(result.message).toContain("provider=Stealth");
    expect(result.message).toContain("Unsupported strict function schema");
    expect(result.message).toContain("token=[API KEY REDACTED]");
    expect(result.message).not.toContain("sk-or-v1-secret-value");
  });

  it("reports provider HTTP failures without exposing an Authorization bearer value", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
      error: { message: "Invalid token. Bearer very-secret-token" }
    }), {
      status: 401,
      headers: { "content-type": "application/json" }
    })));

    const result = await testResponsesConnection(profile, "very-secret-token");

    expect(result.ok).toBe(false);
    expect(result.message).toContain("Bearer [REDACTED]");
    expect(result.message).not.toContain("very-secret-token");
  });
});
