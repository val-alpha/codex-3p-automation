import type { ConnectionTestResult, ProviderProfile } from "./types.js";

export function normalizeBaseUrl(value: string): string {
  let trimmed = value.trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Base URL must be a valid absolute URL.");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("Base URL must not contain credentials, query parameters, or a fragment.");
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, "");
  const localHosts = ["localhost", "127.0.0.1", "::1"];
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && localHosts.includes(hostname))) {
    throw new Error("Base URL must use HTTPS. HTTP is allowed only for localhost.");
  }
  // Codex appends /responses to base_url itself; accept pasted endpoint URLs but store only the API root.
  if (trimmed.toLowerCase().endsWith("/responses")) {
    trimmed = trimmed.slice(0, -"/responses".length);
  }
  // Accept either an API root or a pasted full Responses URL, but persist only the API root.
  return trimmed.replace(/\\/responses$/i, "");
}

export function getResponsesEndpoint(baseUrl: string): string {
  const normalized = normalizeBaseUrl(baseUrl);
  return normalized.endsWith("/responses") ? normalized : normalized + "/responses";
}

function extractText(payload: Record<string, unknown>): string {
  if (typeof payload.output_text === "string") return payload.output_text;
  if (!Array.isArray(payload.output)) return "";
  const chunks: string[] = [];
  for (const item of payload.output) {
    if (!item || typeof item !== "object") continue;
    const content = (item as Record<string, unknown>).content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (!part || typeof part !== "object") continue;
      const text = (part as Record<string, unknown>).text;
      if (typeof text === "string") chunks.push(text);
    }
  }
  return chunks.join("\n");
}

function safeErrorText(value: string): string {
  return value
    .replace(/Bearer\s+[^\s\"']+/gi, "Bearer [REDACTED]")
    .replace(/sk-or-v1-[A-Za-z0-9_-]+/g, "[API KEY REDACTED]")
    .slice(0, 1200);
}

async function postResponses(
  profile: ProviderProfile,
  apiKey: string,
  body: Record<string, unknown>
): Promise<{ payload: Record<string, unknown>; status: number }> {
  const response = await fetch(getResponsesEndpoint(profile.baseUrl), {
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
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      payload = parsed as Record<string, unknown>;
    }
  } catch {
    // A non-JSON body is reported below as a bounded diagnostic.
  }

  if (!response.ok) {
    const errorObject = payload?.error;
    const errorMessage =
      errorObject && typeof errorObject === "object" && "message" in errorObject &&
      typeof (errorObject as { message?: unknown }).message === "string"
        ? (errorObject as { message: string }).message
        : raw || response.statusText;
    throw new Error("HTTP " + response.status + ": " + safeErrorText(errorMessage));
  }

  if (!payload) {
    throw new Error("The endpoint returned HTTP success but the body was not valid JSON.");
  }
  if (payload.error && typeof payload.error === "object") {
    throw new Error("The provider returned an API error: " + safeErrorText(JSON.stringify(payload.error)));
  }
  return { payload, status: response.status };
}

export async function testResponsesConnection(
  profile: ProviderProfile,
  apiKey: string
): Promise<ConnectionTestResult> {
  const endpoint = getResponsesEndpoint(profile.baseUrl);
  try {
    const result = await postResponses(profile, apiKey, {
      model: profile.model,
      input: "Reply with exactly the text OK.",
      max_output_tokens: 64,
      store: false,
      stream: false
    });
    const text = extractText(result.payload);
    return {
      ok: true,
      status: result.status,
      model: profile.model,
      endpoint,
      message: text ? "Responses API inference succeeded." : "Responses API returned HTTP success; no output_text was found.",
      ...(text ? { outputText: text.slice(0, 300) } : {})
    };
  } catch (error) {
    return {
      ok: false,
      model: profile.model,
      endpoint,
      message: error instanceof Error ? error.message : "Unknown provider error."
    };
  }
}

export async function testFunctionCalling(
  profile: ProviderProfile,
  apiKey: string
): Promise<{ ok: boolean; message: string }> {
  const functionName = "codex_3p_automation_probe";
  try {
    const result = await postResponses(profile, apiKey, {
      model: profile.model,
      input: "Call the codex_3p_automation_probe function with ok set to true. Do not answer in text.",
      max_output_tokens: 128,
      store: false,
      stream: false,
      tool_choice: { type: "function", name: functionName },
      tools: [
        {
          type: "function",
          name: functionName,
          description: "A harmless compatibility test function. Do not execute any external action.",
          parameters: {
            type: "object",
            properties: { ok: { type: "boolean" } },
            required: ["ok"],
            additionalProperties: false
          },
          strict: true
        }
      ]
    });

    const output = result.payload.output;
    const found = Array.isArray(output) && output.some((item) => {
      if (!item || typeof item !== "object") return false;
      const candidate = item as Record<string, unknown>;
      return candidate.type === "function_call" && candidate.name === functionName &&
        typeof candidate.arguments === "string";
    });
    return found
      ? { ok: true, message: "The model returned a Responses API function_call item." }
      : { ok: false, message: "The request succeeded, but no matching function_call item was returned. Tool calling may not be supported by this model/provider." };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : "Unknown tool-call compatibility error."
    };
  }
}

export async function testResponsesStreaming(
  profile: ProviderProfile,
  apiKey: string
): Promise<{ ok: boolean; message: string; eventTypes: string[] }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 45_000);
  const eventTypes = new Set<string>();
  let sawOutputDelta = false;
  let sawCompleted = false;
  let sawFailed = false;

  try {
    const response = await fetch(getResponsesEndpoint(profile.baseUrl), {
      method: "POST",
      headers: {
        Authorization: "Bearer " + apiKey,
        "Content-Type": "application/json",
        Accept: "text/event-stream"
      },
      body: JSON.stringify({
        model: profile.model,
        input: "Reply with exactly the text OK.",
        max_output_tokens: 32,
        store: false,
        stream: true
      }),
      signal: controller.signal
    });

    if (!response.ok) {
      const raw = await response.text();
      throw new Error("HTTP " + response.status + ": " + safeErrorText(raw || response.statusText));
    }
    if (!response.body) throw new Error("The provider returned no streaming response body.");

    const contentType = response.headers.get("content-type") || "";
    if (!contentType.toLowerCase().includes("text/event-stream")) {
      throw new Error("Expected text/event-stream but received " + (contentType || "an unknown content type") + ".");
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (!sawCompleted && !sawFailed) {
        const result = await reader.read();
        if (result.done) break;

        buffer += decoder.decode(result.value, { stream: true });
        while (true) {
          const match = /\r?\n\r?\n/.exec(buffer);
          if (!match || match.index === undefined) break;
          const block = buffer.slice(0, match.index);
          buffer = buffer.slice(match.index + match[0].length);

          const data = block
            .split(/\r?\n/)
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trim())
            .join("\n");
          if (!data || data === "[DONE]") continue;

          let event: Record<string, unknown>;
          try {
            const parsed: unknown = JSON.parse(data);
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
            event = parsed as Record<string, unknown>;
          } catch {
            continue;
          }

          if (typeof event.type === "string") {
            eventTypes.add(event.type);
            if (event.type === "response.output_text.delta") sawOutputDelta = true;
            if (event.type === "response.completed") sawCompleted = true;
            if (event.type === "response.failed") sawFailed = true;
          }
        }
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }

    if (sawFailed) throw new Error("The provider emitted response.failed during the streaming probe.");
    if (!sawCompleted) throw new Error("The SSE stream ended without response.completed.");
    if (!sawOutputDelta) throw new Error("The stream completed without response.output_text.delta.");

    return {
      ok: true,
      message: "Responses API SSE delivered output_text delta and response.completed events.",
      eventTypes: [...eventTypes]
    };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : "Unknown streaming error.",
      eventTypes: [...eventTypes]
    };
  } finally {
    clearTimeout(timeout);
  }
}
