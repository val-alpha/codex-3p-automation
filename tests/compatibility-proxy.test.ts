import { afterEach, describe, expect, it, vi } from "vitest";
import {
  chatCompletionToResponses,
  createCompatibilityProxyServer,
  resolveChatMaxTokens,
  responsesInputToChatMessages,
  responsesRequestToChatRequest
} from "../src/compatibility-proxy.js";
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

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe("Responses to Chat Completions request translation", () => {
  it("maps Responses messages and instructions into Chat messages", () => {
    const messages = responsesInputToChatMessages([
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "Hello" }]
      },
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "Hi" }]
      }
    ], "Be concise");

    expect(messages).toEqual([
      { role: "system", content: "Be concise" },
      { role: "user", content: [{ type: "text", text: "Hello" }] },
      { role: "assistant", content: [{ type: "text", text: "Hi" }] }
    ]);
  });

  it("flattens namespace-wrapped function tools for Chat Completions", () => {
    const request = responsesRequestToChatRequest({
      model: profile.model,
      input: "Check the workspace",
      tools: [{
        type: "namespace",
        name: "mcp__workspace",
        description: "Workspace tools",
        tools: [{
          type: "function",
          name: "bash",
          description: "Run a command",
          parameters: {
            type: "object",
            properties: { command: { type: "string" } },
            required: ["command"]
          }
        }]
      }]
    });

    expect(request.tools).toEqual([{
      type: "function",
      function: {
        name: "mcp__workspace__bash",
        description: "Workspace tools\n\nRun a command",
        parameters: {
          type: "object",
          properties: { command: { type: "string" } },
          required: ["command"]
        }
      }
    }]);
  });

  it("maps function_call and function_call_output items into Chat tool messages", () => {
    const messages = responsesInputToChatMessages([
      {
        type: "function_call",
        id: "fc_1",
        call_id: "call_1",
        name: "get_weather",
        arguments: "{\"city\":\"Banjarbaru\"}"
      },
      {
        type: "function_call_output",
        call_id: "call_1",
        output: "{\"temperature\":31}"
      }
    ]);

    expect(messages[0]).toMatchObject({
      role: "assistant",
      tool_calls: [{
        id: "call_1",
        type: "function",
        function: { name: "get_weather", arguments: "{\"city\":\"Banjarbaru\"}" }
      }]
    });
    expect(messages[1]).toEqual({
      role: "tool",
      tool_call_id: "call_1",
      content: "{\"temperature\":31}"
    });
  });

  it("maps Response function tools and degrades unsupported forced choices to auto", () => {
    const request = responsesRequestToChatRequest({
      model: "stealth/crouton-alpha",
      input: "Call the tool",
      max_output_tokens: 512,
      tool_choice: "required",
      tools: [{
        type: "function",
        name: "probe",
        description: "Probe",
        strict: true,
        parameters: {
          type: "object",
          properties: { ok: { type: "boolean" } },
          required: ["ok"],
          additionalProperties: false
        }
      }]
    });

    expect(request.model).toBe("stealth/crouton-alpha");
    expect(request.max_tokens).toBe(512);
    expect(request.tool_choice).toBe("auto");
    expect(request.tools).toEqual([{
      type: "function",
      function: {
        name: "probe",
        description: "Probe",
        parameters: {
          type: "object",
          properties: { ok: { type: "boolean" } },
          required: ["ok"],
          additionalProperties: false
        }
      }
    }]);
    expect(request.messages).toEqual([{ role: "user", content: "Call the tool" }]);
  });

  it("preserves the requested output ceiling instead of silently scaling it by reasoning effort", () => {
    expect(resolveChatMaxTokens(128)).toBe(128);
    expect(resolveChatMaxTokens(4096)).toBe(4096);
    expect(resolveChatMaxTokens(undefined)).toBeUndefined();
    expect(resolveChatMaxTokens(Number.POSITIVE_INFINITY)).toBeUndefined();

    const request = responsesRequestToChatRequest({
      model: profile.model,
      input: "Answer briefly",
      max_output_tokens: 128,
      reasoning: { effort: "high" }
    });
    expect(request.max_tokens).toBe(128);
    expect(request.reasoning).toEqual({ effort: "high" });
    expect(request).not.toHaveProperty("reasoning_effort");
  });

  it("maps reasoning_effort shorthand without duplicating a nested effort", () => {
    const shorthand = responsesRequestToChatRequest({
      model: profile.model,
      input: "Reason carefully",
      max_output_tokens: 4096,
      reasoning_effort: "high"
    });
    expect(shorthand.reasoning_effort).toBe("high");
    expect(shorthand.max_tokens).toBe(4096);

    const nestedWins = responsesRequestToChatRequest({
      model: profile.model,
      input: "Reason carefully",
      reasoning: { effort: "minimal" },
      reasoning_effort: "high"
    });
    expect(nestedWins.reasoning).toEqual({ effort: "minimal" });
    expect(nestedWins).not.toHaveProperty("reasoning_effort");
  });

  it("maps Responses JSON schema output format to Chat Completions response_format", () => {
    const request = responsesRequestToChatRequest({
      model: profile.model,
      input: "Return JSON",
      text: {
        format: {
          type: "json_schema",
          name: "answer",
          strict: true,
          schema: {
            type: "object",
            properties: { answer: { type: "string" } },
            required: ["answer"]
          }
        }
      }
    });
    expect(request.response_format).toEqual({
      type: "json_schema",
      json_schema: {
        name: "answer",
        strict: true,
        schema: {
          type: "object",
          properties: { answer: { type: "string" } },
          required: ["answer"]
        }
      }
    });
  });

  it("omits hosted Responses-only tools that cannot run through Chat Completions", () => {
    const request = responsesRequestToChatRequest({
      model: "stealth/crouton-alpha",
      input: "Search the web",
      tools: [{ type: "web_search_preview" }, { type: "tool_search" }]
    });
    expect(request.tools).toBeUndefined();
    expect(request.messages).toEqual([{ role: "user", content: "Search the web" }]);
  });

  it("still rejects unknown Responses tool types", () => {
    expect(() => responsesRequestToChatRequest({
      model: "stealth/crouton-alpha",
      input: "Unknown tool",
      tools: [{ type: "some_future_tool" }]
    })).toThrow(/cannot translate Responses tool type/);
  });
});

describe("Chat Completions to Responses response translation", () => {
  it("maps assistant text into a completed Responses object", () => {
    const response = chatCompletionToResponses({
      id: "chatcmpl_1",
      created: 1_700_000_000,
      model: "stealth/crouton-alpha",
      choices: [{
        finish_reason: "stop",
        message: { role: "assistant", content: "Hello from Crouton." }
      }],
      usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 }
    }, profile.model, "resp_test");

    expect(response).toMatchObject({
      id: "resp_test",
      object: "response",
      status: "completed",
      output_text: "Hello from Crouton.",
      output: [{
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: "Hello from Crouton." }]
      }],
      usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 }
    });
  });

  it("restores namespace metadata when converting a Chat function call back to Responses", () => {
    const response = chatCompletionToResponses({
      model: profile.model,
      choices: [{
        finish_reason: "tool_calls",
        message: {
          role: "assistant",
          content: null,
          tool_calls: [{
            id: "call_bash",
            type: "function",
            function: { name: "mcp__workspace__bash", arguments: "{\"command\":\"pwd\"}" }
          }]
        }
      }]
    }, profile.model, "resp_namespace", new Map([
      ["mcp__workspace__bash", { namespace: "mcp__workspace", name: "bash" }]
    ]));

    expect(response.output).toEqual([expect.objectContaining({
      type: "function_call",
      call_id: "call_bash",
      namespace: "mcp__workspace",
      name: "bash"
    })]);
  });

  it("replays namespaced function calls into Chat history using their encoded names", () => {
    const messages = responsesInputToChatMessages([{
      type: "function_call",
      call_id: "call_bash",
      namespace: "mcp__workspace",
      name: "bash",
      arguments: "{}"
    }]);

    expect(messages).toEqual([{
      role: "assistant",
      content: null,
      tool_calls: [{
        id: "call_bash",
        type: "function",
        function: { name: "mcp__workspace__bash", arguments: "{}" }
      }]
    }]);
  });

  it("maps Chat tool_calls into Responses function_call items", () => {
    const response = chatCompletionToResponses({
      model: profile.model,
      choices: [{
        finish_reason: "tool_calls",
        message: {
          role: "assistant",
          content: null,
          tool_calls: [{
            id: "call_123",
            type: "function",
            function: { name: "probe", arguments: "{\"ok\":true}" }
          }]
        }
      }]
    }, profile.model, "resp_tool");

    expect(response).toMatchObject({
      status: "completed",
      output: [{
        type: "function_call",
        call_id: "call_123",
        name: "probe",
        arguments: "{\"ok\":true}"
      }]
    });
  });

  it("maps length termination to Responses incomplete status", () => {
    const response = chatCompletionToResponses({
      choices: [{
        finish_reason: "length",
        message: { role: "assistant", content: "truncated" }
      }]
    }, profile.model, "resp_length");
    expect(response).toMatchObject({
      status: "incomplete",
      incomplete_details: { reason: "max_output_tokens" }
    });
  });
});

describe("local HTTP compatibility proxy", () => {
  it("forwards Chat Completions requests and returns Responses JSON", async () => {
    const upstreamFetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      id: "chatcmpl_2",
      model: profile.model,
      choices: [{
        finish_reason: "stop",
        message: { role: "assistant", content: "OK from upstream" }
      }]
    }), {
      status: 200,
      headers: { "content-type": "application/json" }
    }));
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("https://openrouter.ai/")) return upstreamFetch(input, init);
      return originalFetch(input, init);
    }) as typeof fetch;

    const server = createCompatibilityProxyServer(profile);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Test server did not bind.");
    try {
      const result = await originalFetch("http://127.0.0.1:" + address.port + "/v1/responses", {
        method: "POST",
        headers: {
          Authorization: "Bearer test-openrouter-key",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          model: profile.model,
          input: "Say OK",
          stream: false
        })
      });
      const body = await result.json() as Record<string, unknown>;
      expect(result.status).toBe(200);
      expect(body.status).toBe("completed");
      expect(body.output_text).toBe("OK from upstream");
      expect(upstreamFetch).toHaveBeenCalledOnce();
      const init = upstreamFetch.mock.calls[0]?.[1] as RequestInit;
      const request = JSON.parse(String(init.body)) as Record<string, unknown>;
      expect(String(upstreamFetch.mock.calls[0]?.[0])).toBe("https://openrouter.ai/api/v1/chat/completions");
      expect(request.messages).toEqual([{ role: "user", content: "Say OK" }]);
      expect((init.headers as Record<string, string>).Authorization).toBe("Bearer test-openrouter-key");
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("converts upstream Chat SSE chunks into a Responses SSE lifecycle", async () => {
    const chunks = [
      'data: {"id":"chatcmpl_3","model":"stealth/crouton-alpha","choices":[{"index":0,"delta":{"role":"assistant","content":"Hello "},"finish_reason":null}]}',
      'data: {"id":"chatcmpl_3","model":"stealth/crouton-alpha","choices":[{"index":0,"delta":{"content":"world"},"finish_reason":null}]}',
      'data: {"id":"chatcmpl_3","model":"stealth/crouton-alpha","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
      "data: [DONE]"
    ].join("\n\n") + "\n\n";
    const upstreamFetch = vi.fn().mockResolvedValue(new Response(chunks, {
      status: 200,
      headers: { "content-type": "text/event-stream" }
    }));
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith("https://openrouter.ai/")) return upstreamFetch(input, init);
      return originalFetch(input, init);
    }) as typeof fetch;

    const server = createCompatibilityProxyServer(profile);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Test server did not bind.");
    try {
      const result = await originalFetch("http://127.0.0.1:" + address.port + "/v1/responses", {
        method: "POST",
        headers: {
          Authorization: "Bearer test-openrouter-key",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ model: profile.model, input: "Say hello", stream: true })
      });
      const body = await result.text();
      expect(result.status).toBe(200);
      expect(body).toContain("event: response.created");
      expect(body).toContain("event: response.output_text.delta");
      expect(body).toContain("Hello ");
      expect(body).toContain("world");
      expect(body).toContain("event: response.completed");
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("restores namespaced tool calls in the Responses SSE stream", async () => {
    const chunks = [
      'data: {"id":"chatcmpl_ns","model":"stealth/crouton-alpha","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_bash","type":"function","function":{"name":"mcp__workspace__bash","arguments":"{\\"command\\":\\"pwd\\"}"}}]},"finish_reason":null}]}',
      'data: {"id":"chatcmpl_ns","model":"stealth/crouton-alpha","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}',
      "data: [DONE]"
    ].join("\n\n") + "\n\n";
    const upstreamFetch = vi.fn().mockResolvedValue(new Response(chunks, {
      status: 200,
      headers: { "content-type": "text/event-stream" }
    }));
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith("https://openrouter.ai/")) return upstreamFetch(input, init);
      return originalFetch(input, init);
    }) as typeof fetch;

    const server = createCompatibilityProxyServer(profile);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Test server did not bind.");
    try {
      const result = await originalFetch("http://127.0.0.1:" + address.port + "/v1/responses", {
        method: "POST",
        headers: {
          Authorization: "Bearer test-key",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          model: profile.model,
          input: "Check the current workspace directory",
          stream: true,
          tools: [{
            type: "namespace",
            name: "mcp__workspace",
            description: "Workspace tools",
            tools: [{
              type: "function",
              name: "bash",
              description: "Run a workspace command",
              parameters: { type: "object", properties: { command: { type: "string" } } }
            }]
          }]
        })
      });
      const body = await result.text();
      expect(result.status).toBe(200);
      expect(body).toContain('"namespace":"mcp__workspace"');
      expect(body).toContain('"name":"bash"');
      const init = upstreamFetch.mock.calls[0]?.[1] as RequestInit;
      const request = JSON.parse(String(init.body)) as Record<string, unknown>;
      expect(request.tools).toEqual([expect.objectContaining({
        type: "function",
        function: expect.objectContaining({ name: "mcp__workspace__bash" })
      })]);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("preserves assistant tool calls and tool output across previous_response_id", async () => {
    const upstreamFetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        model: profile.model,
        choices: [{
          finish_reason: "tool_calls",
          message: {
            role: "assistant",
            content: null,
            tool_calls: [{
              id: "call_weather",
              type: "function",
              function: { name: "get_weather", arguments: "{\"city\":\"Banjarbaru\"}" }
            }]
          }
        }]
      }), { status: 200, headers: { "content-type": "application/json" } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        model: profile.model,
        choices: [{
          finish_reason: "stop",
          message: { role: "assistant", content: "It is 31 degrees." }
        }]
      }), { status: 200, headers: { "content-type": "application/json" } }));

    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith("https://openrouter.ai/")) return upstreamFetch(input, init);
      return originalFetch(input, init);
    }) as typeof fetch;

    const server = createCompatibilityProxyServer(profile);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Test server did not bind.");
    try {
      const first = await originalFetch("http://127.0.0.1:" + address.port + "/v1/responses", {
        method: "POST",
        headers: { Authorization: "Bearer test-key", "Content-Type": "application/json" },
        body: JSON.stringify({
          model: profile.model,
          input: "What is the weather?",
          tools: [{
            type: "function",
            name: "get_weather",
            parameters: { type: "object", properties: { city: { type: "string" } } }
          }]
        })
      });
      const firstBody = await first.json() as Record<string, unknown>;
      expect(firstBody.output).toEqual([expect.objectContaining({
        type: "function_call",
        call_id: "call_weather",
        name: "get_weather"
      })]);

      const second = await originalFetch("http://127.0.0.1:" + address.port + "/v1/responses", {
        method: "POST",
        headers: { Authorization: "Bearer test-key", "Content-Type": "application/json" },
        body: JSON.stringify({
          previous_response_id: firstBody.id,
          input: [{
            type: "function_call_output",
            call_id: "call_weather",
            output: "{\"temperature\":31}"
          }]
        })
      });
      expect(second.status).toBe(200);

      const init = upstreamFetch.mock.calls[1]?.[1] as RequestInit;
      const request = JSON.parse(String(init.body)) as Record<string, unknown>;
      expect(request.messages).toEqual([
        { role: "user", content: "What is the weather?" },
        {
          role: "assistant",
          content: null,
          tool_calls: [{
            id: "call_weather",
            type: "function",
            function: { name: "get_weather", arguments: "{\"city\":\"Banjarbaru\"}" }
          }]
        },
        { role: "tool", tool_call_id: "call_weather", content: "{\"temperature\":31}" }
      ]);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("keeps conversation context for previous_response_id", async () => {
    const upstreamFetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        model: profile.model,
        choices: [{ finish_reason: "stop", message: { role: "assistant", content: "First answer" } }]
      }), { status: 200, headers: { "content-type": "application/json" } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        model: profile.model,
        choices: [{ finish_reason: "stop", message: { role: "assistant", content: "Second answer" } }]
      }), { status: 200, headers: { "content-type": "application/json" } }));
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith("https://openrouter.ai/")) return upstreamFetch(input, init);
      return originalFetch(input, init);
    }) as typeof fetch;

    const server = createCompatibilityProxyServer(profile);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Test server did not bind.");
    try {
      const first = await originalFetch("http://127.0.0.1:" + address.port + "/v1/responses", {
        method: "POST",
        headers: { Authorization: "Bearer test-key", "Content-Type": "application/json" },
        body: JSON.stringify({ input: "Remember the word banana", stream: false })
      });
      const firstBody = await first.json() as Record<string, unknown>;
      const firstId = String(firstBody.id);

      const second = await originalFetch("http://127.0.0.1:" + address.port + "/v1/responses", {
        method: "POST",
        headers: { Authorization: "Bearer test-key", "Content-Type": "application/json" },
        body: JSON.stringify({
          previous_response_id: firstId,
          input: "What word did I ask you to remember?",
          stream: false
        })
      });
      expect(second.status).toBe(200);
      const init = upstreamFetch.mock.calls[1]?.[1] as RequestInit;
      const request = JSON.parse(String(init.body)) as Record<string, unknown>;
      expect(request.messages).toEqual([
        { role: "user", content: "Remember the word banana" },
        { role: "assistant", content: "First answer" },
        { role: "user", content: "What word did I ask you to remember?" }
      ]);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});
