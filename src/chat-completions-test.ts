import type { ProviderProfile } from "./types.js";

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function safeError(value: string, apiKey: string): string {
  return value
    .replaceAll(apiKey, "[API KEY REDACTED]")
    .replace(/Bearer\s+[^ \t\r\n"']+/gi, "Bearer [REDACTED]")
    .replace(/sk-(?:or-v1|proj|live|test)-?[A-Za-z0-9_-]+/gi, "[API KEY REDACTED]")
    .slice(0, 1200);
}

function getErrorMessage(payload: Record<string, unknown> | null, raw: string, apiKey: string): string {
  const error = payload ? asRecord(payload.error) : null;
  if (error && typeof error.message === "string") return safeError(error.message, apiKey);
  if (payload && typeof payload.message === "string") return safeError(payload.message, apiKey);
  return safeError(raw || "Provider returned an empty error response.", apiKey);
}

export function getChatCompletionsEndpoint(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "") + "/chat/completions";
}

function buildBaseRequest(profile: ProviderProfile, messages: unknown[], stream: boolean): Record<string, unknown> {
  return {
    model: profile.model,
    messages,
    max_tokens: 128,
    stream
  };
}

async function postChatCompletions(
  profile: ProviderProfile,
  apiKey: string,
  body: Record<string, unknown>
): Promise<{ payload: Record<string, unknown>; status: number }> {
  const response = await fetch(getChatCompletionsEndpoint(profile.baseUrl), {
    method: "POST",
    headers: {
      Authorization: "Bearer " + apiKey,
      "Content-Type": "application/json",
      Accept: "application/json"
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(45_000)
  });
  const raw = await response.text();
  let payload: Record<string, unknown> | null = null;
  try {
    payload = asRecord(JSON.parse(raw));
  } catch {
    // Report a bounded upstream diagnostic below.
  }
  if (!response.ok) {
    throw new Error("HTTP " + response.status + ": " + getErrorMessage(payload, raw, apiKey));
  }
  if (!payload) throw new Error("The Chat Completions endpoint returned invalid JSON.");
  if (payload.error) throw new Error("Provider error: " + getErrorMessage(payload, raw, apiKey));
  return { payload, status: response.status };
}

function getFirstChoice(payload: Record<string, unknown>): Record<string, unknown> | null {
  const choices = payload.choices;
  if (!Array.isArray(choices) || choices.length === 0) return null;
  return asRecord(choices[0]);
}

function extractAssistantText(messageValue: unknown): string {
  const message = asRecord(messageValue);
  if (!message) return "";
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content.map((partValue) => {
    const part = asRecord(partValue);
    if (!part) return "";
    return typeof part.text === "string" ? part.text : "";
  }).join("");
}

export async function testChatCompletionsConnection(
  profile: ProviderProfile,
  apiKey: string
): Promise<{ ok: boolean; message: string; endpoint: string }> {
  const endpoint = getChatCompletionsEndpoint(profile.baseUrl);
  try {
    const result = await postChatCompletions(
      profile,
      apiKey,
      buildBaseRequest(profile, [{ role: "user", content: "Reply with exactly the text OK." }], false)
    );
    const choice = getFirstChoice(result.payload);
    const message = choice ? asRecord(choice.message) : null;
    const text = extractAssistantText(message);
    if (!text.trim()) {
      return {
        ok: false,
        endpoint,
        message: "The Chat Completions endpoint returned HTTP success but no assistant text. finish_reason=" +
          String(choice?.finish_reason ?? "not provided") + "."
      };
    }
    return {
      ok: true,
      endpoint,
      message: "Chat Completions inference returned assistant text."
    };
  } catch (error) {
    return {
      ok: false,
      endpoint,
      message: error instanceof Error ? error.message : "Unknown Chat Completions error."
    };
  }
}

export async function testChatCompletionsStreaming(
  profile: ProviderProfile,
  apiKey: string
): Promise<{ ok: boolean; message: string; eventTypes: string[] }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 45_000);
  const endpoint = getChatCompletionsEndpoint(profile.baseUrl);
  const eventTypes = new Set<string>();
  let textReceived = false;
  let sawDone = false;
  let buffer = "";

  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + apiKey,
        "Content-Type": "application/json",
        Accept: "text/event-stream"
      },
      body: JSON.stringify(buildBaseRequest(
        profile,
        [{ role: "user", content: "Reply with exactly the text OK." }],
        true
      )),
      signal: controller.signal
    });

    if (!response.ok) {
      const raw = await response.text();
      throw new Error("HTTP " + response.status + ": " + getErrorMessage(null, raw, apiKey));
    }
    if (!response.body) throw new Error("The provider returned no streaming response body.");
    const contentType = response.headers.get("content-type") || "";
    if (!contentType.toLowerCase().includes("text/event-stream")) {
      throw new Error("Expected text/event-stream but received " + (contentType || "unknown") + ".");
    }

    const decoder = new TextDecoder();
    const reader = response.body.getReader();
    const processBlock = (block: string): void => {
      for (const line of block.split(/\r?\n/)) {
        if (!line.startsWith("data:")) continue;
        const value = line.slice(5).trim();
        if (value === "[DONE]") {
          sawDone = true;
          eventTypes.add("[DONE]");
          continue;
        }
        try {
          const event = asRecord(JSON.parse(value));
          if (!event) continue;
          eventTypes.add(typeof event.object === "string" ? event.object : "chat.completion.chunk");
          const choices = Array.isArray(event.choices) ? event.choices : [];
          const choice = asRecord(choices[0]);
          const delta = choice ? asRecord(choice.delta) : null;
          if (typeof delta?.content === "string" && delta.content.length > 0) textReceived = true;
        } catch {
          // Ignore provider keep-alives and non-JSON comments.
        }
      }
    };

    try {
      while (!sawDone) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        let boundary: RegExpExecArray | null;
        while ((boundary = /\r?\n\r?\n/.exec(buffer)) !== null) {
          const block = buffer.slice(0, boundary.index);
          buffer = buffer.slice(boundary.index + boundary[0].length);
          processBlock(block);
          if (sawDone) break;
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) processBlock(buffer);
    } finally {
      await reader.cancel().catch(() => undefined);
    }

    if (!textReceived) throw new Error("The Chat Completions stream ended without assistant text.");
    if (!sawDone) throw new Error("The Chat Completions stream ended without the [DONE] terminator.");
    return {
      ok: true,
      message: "Chat Completions SSE delivered assistant text and [DONE].",
      eventTypes: [...eventTypes]
    };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : "Unknown Chat Completions streaming error.",
      eventTypes: [...eventTypes]
    };
  } finally {
    clearTimeout(timeout);
  }
}

export async function testChatCompletionsFunctionCalling(
  profile: ProviderProfile,
  apiKey: string
): Promise<{ ok: boolean; message: string }> {
  const functionName = "codex_3p_automation_probe";
  try {
    const result = await postChatCompletions(profile, apiKey, {
      ...buildBaseRequest(profile, [
        {
          role: "user",
          content: 'Call the codex_3p_automation_probe function with the JSON argument {"ok":true}. Do not answer in text.'
        }
      ], false),
      tool_choice: "auto",
      tools: [{
        type: "function",
        function: {
          name: functionName,
          description: "Harmless compatibility check. Do not execute an external action.",
          parameters: {
            type: "object",
            properties: { ok: { type: "boolean" } },
            required: ["ok"]
          }
        }
      }]
    });
    const choice = getFirstChoice(result.payload);
    const message = choice ? asRecord(choice.message) : null;
    const toolCalls = message && Array.isArray(message.tool_calls) ? message.tool_calls : [];
    const toolCall = toolCalls.map(asRecord).find((candidate) => {
      const fn = candidate ? asRecord(candidate.function) : null;
      return fn?.name === functionName;
    });
    const fn = toolCall ? asRecord(toolCall.function) : null;
    if (!fn || typeof fn.arguments !== "string") {
      return {
        ok: false,
        message: "The endpoint returned HTTP success but no matching Chat Completions tool_call. finish_reason=" +
          String(choice?.finish_reason ?? "not provided") + "."
      };
    }
    let args: unknown;
    try {
      args = JSON.parse(fn.arguments);
    } catch {
      return { ok: false, message: "The model returned a tool_call with invalid JSON arguments." };
    }
    if (asRecord(args)?.ok !== true) {
      return { ok: false, message: "The model returned a tool_call, but its arguments did not contain ok=true." };
    }
    return { ok: true, message: "Chat Completions returned a valid tool_call with JSON arguments." };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : "Unknown Chat Completions function-calling error."
    };
  }
}
