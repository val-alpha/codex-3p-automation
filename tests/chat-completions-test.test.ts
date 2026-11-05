import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CHAT_COMPLETIONS_PROBE_MAX_TOKENS,
  CHAT_COMPLETIONS_PROBE_REASONING_EFFORT,
  testChatCompletionsConnection,
  testChatCompletionsFunctionCalling,
  testChatCompletionsStreaming
} from "../src/chat-completions-test.js";
import type { ProviderProfile } from "../src/types.js";

const profile: ProviderProfile = {
  id: "codex-3p-openrouter",
  name: "OpenRouter",
  baseUrl: "https://openrouter.ai/api/v1",
  model: "stealth/crouton-alpha",
  reasoningEffort: "high",
  upstreamApi: "chat-completions",
  proxyPort: 8765,
  createdAt: "2026-11-05T00:00:00.000Z"
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Chat Completions compatibility probes", () => {
  it("tests plain inference through /chat/completions", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }]
    }), { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await testChatCompletionsConnection(profile, "test-key");
    expect(result.ok).toBe(true);
    expect(result.endpoint).toBe("https://openrouter.ai/api/v1/chat/completions");
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(JSON.parse(String(init.body))).toMatchObject({
      model: "stealth/crouton-alpha",
      messages: [{ role: "user", content: "Reply with exactly the text OK." }],
      max_tokens: CHAT_COMPLETIONS_PROBE_MAX_TOKENS,
      reasoning: { effort: CHAT_COMPLETIONS_PROBE_REASONING_EFFORT },
      stream: false
    });
  });

  it("retries inference without reasoning when the provider rejects the optional extension", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: "Unsupported parameter: reasoning" } }), {
        status: 400, headers: { "content-type": "application/json" }
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }]
      }), { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await testChatCompletionsConnection(profile, "test-key");
    expect(result.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const first = JSON.parse(String((fetchMock.mock.calls[0]?.[1] as RequestInit).body));
    const retry = JSON.parse(String((fetchMock.mock.calls[1]?.[1] as RequestInit).body));
    expect(first.reasoning).toEqual({ effort: "minimal" });
    expect(retry.reasoning).toBeUndefined();
    expect(retry.max_tokens).toBe(CHAT_COMPLETIONS_PROBE_MAX_TOKENS);
  });

  it("requires assistant text and reports empty completions as failure", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
      choices: [{ message: { role: "assistant", content: null }, finish_reason: "length" }],
      usage: {
        completion_tokens: 4096,
        completion_tokens_details: { reasoning_tokens: 4096 }
      }
    }), { status: 200, headers: { "content-type": "application/json" } })));
    const result = await testChatCompletionsConnection(profile, "test-key");
    expect(result.ok).toBe(false);
    expect(result.message).toContain("no assistant text");
    expect(result.message).toContain("reasoning_tokens=4096");
    expect(result.message).toContain("consumed by reasoning");
  });

  it("retries streaming inference without reasoning when the provider rejects it", async () => {
    const stream = [
      'data: {"object":"chat.completion.chunk","choices":[{"delta":{"content":"OK"},"finish_reason":null}]}',
      "data: [DONE]",
      ""
    ].join("\n\n");
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: "Unsupported parameter: reasoning" } }), {
        status: 400, headers: { "content-type": "application/json" }
      }))
      .mockResolvedValueOnce(new Response(stream, {
        status: 200, headers: { "content-type": "text/event-stream" }
      }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await testChatCompletionsStreaming(profile, "test-key");
    expect(result.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const retry = JSON.parse(String((fetchMock.mock.calls[1]?.[1] as RequestInit).body));
    expect(retry.reasoning).toBeUndefined();
    expect(retry.max_tokens).toBe(CHAT_COMPLETIONS_PROBE_MAX_TOKENS);
  });

  it("validates streaming text and the Chat Completions [DONE] terminator", async () => {
    const body = [
      'data: {"object":"chat.completion.chunk","choices":[{"delta":{"content":"O"},"finish_reason":null}]}',
      'data: {"object":"chat.completion.chunk","choices":[{"delta":{"content":"K"},"finish_reason":null}]}',
      "data: [DONE]",
      ""
    ].join("\n\n");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body, {
      status: 200,
      headers: { "content-type": "text/event-stream" }
    })));
    const result = await testChatCompletionsStreaming(profile, "test-key");
    expect(result.ok).toBe(true);
    expect(result.message).toContain("[DONE]");
  });

  it("sends a Chat Completions tools request and validates tool_calls", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      choices: [{
        finish_reason: "tool_calls",
        message: {
          role: "assistant",
          content: null,
          tool_calls: [{
            id: "call_probe",
            type: "function",
            function: { name: "codex_3p_automation_probe", arguments: "{\"ok\":true}" }
          }]
        }
      }]
    }), { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await testChatCompletionsFunctionCalling(profile, "test-key");
    expect(result.ok).toBe(true);
    const init = fetchMock.mock.calls[0]?.[1] as RequestInit;
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body.tool_choice).toBe("auto");
    expect(body.tools).toEqual([expect.objectContaining({
      type: "function",
      function: expect.objectContaining({ name: "codex_3p_automation_probe" })
    })]);
  });

  it("redacts provider credentials from Chat Completions errors", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
      error: { message: "Invalid key sk-or-v1-very-secret" }
    }), { status: 401, headers: { "content-type": "application/json" } })));
    const result = await testChatCompletionsConnection(profile, "sk-or-v1-very-secret");
    expect(result.ok).toBe(false);
    expect(result.message).not.toContain("sk-or-v1-very-secret");
    expect(result.message).toContain("[API KEY REDACTED]");
  });
});
