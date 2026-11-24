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

  const hostname = parsed.hostname.replace("[", "").replace("]", "");
  const localHosts = ["localhost", "127.0.0.1", "::1"];
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && localHosts.includes(hostname))) {
    throw new Error("Base URL must use HTTPS. HTTP is allowed only for localhost.");
  }

  // Codex appends /responses to base_url. Normalize pasted full endpoint URLs to the API root.
  if (trimmed.toLowerCase().endsWith("/responses")) {
    trimmed = trimmed.slice(0, -"/responses".length);
  }
  return trimmed;
}

export function getResponsesEndpoint(baseUrl: string): string {
  const normalized = normalizeBaseUrl(baseUrl);
  return normalized.endsWith("/responses") ? normalized : normalized + "/responses";
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function extractTextFromOutput(output: unknown): string {
  if (!Array.isArray(output)) return "";
  const chunks: string[] = [];
  for (const itemValue of output) {
    const item = asRecord(itemValue);
    if (!item) continue;
    const content = item.content;
    if (typeof content === "string") {
      chunks.push(content);
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const partValue of content) {
      const part = asRecord(partValue);
      if (!part) continue;
      if (typeof part.text === "string") chunks.push(part.text);
      else if (typeof part.output_text === "string") chunks.push(part.output_text);
    }
  }
  return chunks.join("\n");
}

function extractText(payload: Record<string, unknown>): string {
  const candidates = [payload, asRecord(payload.response), asRecord(payload.data)].filter(
    (candidate): candidate is Record<string, unknown> => candidate !== null
  );
  for (const candidate of candidates) {
    if (typeof candidate.output_text === "string" && candidate.output_text.trim()) {
      return candidate.output_text;
    }
    const nestedText = extractTextFromOutput(candidate.output);
    if (nestedText.trim()) return nestedText;
  }
  return "";
}

function getOutputItems(payload: Record<string, unknown>): unknown[] {
  if (Array.isArray(payload.output)) return payload.output;
  const response = asRecord(payload.response);
  return response && Array.isArray(response.output) ? response.output : [];
}

function responseShape(payload: Record<string, unknown>): string {
  const status = typeof payload.status === "string" ? payload.status : "not provided";
  const incomplete = asRecord(payload.incomplete_details);
  const usage = asRecord(payload.usage);
  const outputDetails = usage ? asRecord(usage.output_tokens_details) : null;
  const outputTokens = usage && typeof usage.output_tokens === "number" ? String(usage.output_tokens) : "unknown";
  const reasoningTokens = outputDetails && typeof outputDetails.reasoning_tokens === "number"
    ? String(outputDetails.reasoning_tokens)
    : "unknown";
  const items = getOutputItems(payload);
  const types = [...new Set(items.map((item) => asRecord(item)?.type).filter(
    (type): type is string => typeof type === "string"
  ))];
  return "Response details: status=" + status +
    "; incomplete reason=" + (typeof incomplete?.reason === "string" ? incomplete.reason : "not provided") +
    "; output tokens=" + outputTokens +
    "; reasoning tokens=" + reasoningTokens +
    "; output item types=" + (types.length ? types.join(",") : "none") +
    "; fields=" + Object.keys(payload).filter((key) =>
      ["id", "object", "status", "incomplete_details", "output", "output_text", "error", "usage", "response"].includes(key)
    ).join(",");
}

function buildProbeBody(
  profile: ProviderProfile,
  input: string,
  maxOutputTokens: number,
  stream: boolean
): Record<string, unknown> {
  return {
    model: profile.model,
    input,
    max_output_tokens: maxOutputTokens,
    // Compatibility checks should test the transport, not spend the entire small
    // probe budget on hidden thinking. Some providers count reasoning against this cap.
    reasoning: { effort: "minimal" },
    store: false,
    stream
  };
}

function safeErrorText(value: string): string {
  return value
    .replace(/Bearer\s+[^ \t\r\n"'`]+/gi, "Bearer [REDACTED]")
    .replace(/sk-(?:or-v1|proj|live|test)-?[A-Za-z0-9_-]+/gi, "[API KEY REDACTED]")
    .replace(/((?:api[_-]?key|access[_-]?token|authorization)\s*["']?\s*[:=]\s*["']?)[^,\s"'` }]+/gi, "$1[REDACTED]")
    .slice(0, 1200);
}

function summarizeErrorRecord(error: Record<string, unknown>): string {
  const fields = ["message", "type", "code", "param", "provider_code", "error_type"];
  return fields.flatMap((field) => {
    const value = error[field];
    return typeof value === "string" || typeof value === "number"
      ? [field + "=" + String(value)]
      : [];
  }).join("; ");
}

function providerError(payload: Record<string, unknown>): string | null {
  const errorValue = payload.error;
  const error = asRecord(errorValue);
  if (!error) {
    return typeof errorValue === "string" ? safeErrorText(errorValue) : null;
  }

  const details: string[] = [];
  const summary = summarizeErrorRecord(error);
  if (summary) details.push(summary);

  const metadata = asRecord(error.metadata);
  if (typeof metadata?.provider_name === "string") {
    details.push("provider=" + metadata.provider_name);
  }
  if (typeof metadata?.provider_code === "string" || typeof metadata?.provider_code === "number") {
    details.push("provider_code=" + String(metadata.provider_code));
  }
  if (typeof metadata?.error_type === "string") {
    details.push("error_type=" + metadata.error_type);
  }
  if (typeof payload.error_type === "string") {
    details.push("error_type=" + payload.error_type);
  }

  // Some gateways wrap upstream failures. Preserve the upstream reason instead of
  // collapsing every HTTP 400 into the unhelpful "Provider returned error".
  const rawUpstream = metadata?.raw ?? metadata?.upstream_error ?? metadata?.details ?? error.raw;
  if (typeof rawUpstream === "string") {
    try {
      const parsed = asRecord(JSON.parse(rawUpstream));
      const nestedError = parsed ? (asRecord(parsed.error) || parsed) : null;
      const nestedSummary = nestedError ? summarizeErrorRecord(nestedError) : "";
      details.push(nestedSummary || rawUpstream);
    } catch {
      details.push(rawUpstream);
    }
  } else {
    const nestedUpstream = asRecord(rawUpstream);
    if (nestedUpstream) {
      const nestedError = asRecord(nestedUpstream.error) || nestedUpstream;
      const nestedSummary = summarizeErrorRecord(nestedError);
      if (nestedSummary) details.push(nestedSummary);
    }
  }

  return safeErrorText(details.filter(Boolean).join("; ") || JSON.stringify(error));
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
    payload = asRecord(parsed);
  } catch {
    // A non-JSON body is reported below as a bounded diagnostic.
  }

  if (!response.ok) {
    const errorMessage = payload ? providerError(payload) : null;
    throw new Error("HTTP " + response.status + ": " + safeErrorText(errorMessage || raw || response.statusText));
  }

  if (!payload) {
    throw new Error("The endpoint returned HTTP success but the body was not a valid JSON object.");
  }
  const apiError = providerError(payload);
  if (apiError) {
    throw new Error("The provider returned an API error: " + apiError);
  }
  return { payload, status: response.status };
}

export async function testResponsesConnection(
  profile: ProviderProfile,
  apiKey: string
): Promise<ConnectionTestResult> {
  const endpoint = getResponsesEndpoint(profile.baseUrl);
  try {
    const result = await postResponses(profile, apiKey, buildProbeBody(
      profile,
      "Reply with exactly the text OK.",
      256,
      false
    ));
    const text = extractText(result.payload);
    if (!text.trim()) {
      return {
        ok: false,
        status: result.status,
        model: profile.model,
        endpoint,
        message: "The endpoint returned HTTP success, but no assistant text was found. " +
          responseShape(result.payload) +
          " The compatibility probe requested reasoning effort=minimal and max_output_tokens=256."
      };
    }
    return {
      ok: true,
      status: result.status,
      model: profile.model,
      endpoint,
      message: "Responses API inference succeeded and returned assistant text.",
      outputText: text.slice(0, 300)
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
      ...buildProbeBody(
        profile,
        'Call the codex_3p_automation_probe function with the JSON argument {"ok":true}. Do not answer in text.',
        256,
        false
      ),
      // Leave tool_choice unset (the Responses API default is "auto"). With one
      // tool and an explicit instruction, this tests function calling without
      // relying on optional forced/required tool-choice implementations.
      tools: [
        {
          type: "function",
          name: functionName,
          description: "A harmless compatibility test function. Do not execute any external action.",
          parameters: {
            type: "object",
            properties: { ok: { type: "boolean" } },
            required: ["ok"]
          }
        }
      ]
    });

    const call = getOutputItems(result.payload).map(asRecord).find((candidate) =>
      candidate?.type === "function_call" && candidate.name === functionName
    );
    if (!call || typeof call.arguments !== "string") {
      return {
        ok: false,
        message: "The request succeeded, but no matching Responses API function_call item was returned. " +
          responseShape(result.payload) +
          " The provider may have ignored the tool definition or the model may not support function calling."
      };
    }

    let argumentsValue: unknown;
    try {
      argumentsValue = JSON.parse(call.arguments);
    } catch {
      return { ok: false, message: "The model returned the expected function_call item, but its arguments were not valid JSON." };
    }
    const argumentsRecord = asRecord(argumentsValue);
    if (argumentsRecord?.ok !== true) {
      return { ok: false, message: "The model returned the expected function_call item, but its arguments did not contain ok=true." };
    }

    return {
      ok: true,
      message: "The model returned a valid Responses API function_call item with JSON arguments."
    };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : "Unknown tool-call compatibility error."
    };
  }
}

interface SseFrame {
  eventName: string | null;
  data: string;
}

function parseSseFrame(block: string): SseFrame {
  let eventName: string | null = null;
  const data: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (!line || line.startsWith(":")) continue;
    const separator = line.indexOf(":");
    const field = separator < 0 ? line : line.slice(0, separator);
    let value = separator < 0 ? "" : line.slice(separator + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") eventName = value;
    if (field === "data") data.push(value);
  }
  return { eventName, data: data.join("\n") };
}

export async function testResponsesStreaming(
  profile: ProviderProfile,
  apiKey: string
): Promise<{ ok: boolean; message: string; eventTypes: string[] }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 45_000);
  const eventTypes = new Set<string>();
  let sawOutputText = false;
  let sawCompleted = false;
  let sawDoneMarker = false;
  let terminalFailure: string | null = null;

  try {
    const response = await fetch(getResponsesEndpoint(profile.baseUrl), {
      method: "POST",
      headers: {
        Authorization: "Bearer " + apiKey,
        "Content-Type": "application/json",
        Accept: "text/event-stream"
      },
      body: JSON.stringify(buildProbeBody(
        profile,
        "Reply with exactly the text OK.",
        256,
        true
      )),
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

    const processBlock = (block: string): void => {
      if (!block.trim()) return;
      const frame = parseSseFrame(block);
      if (frame.eventName) eventTypes.add(frame.eventName);
      if (!frame.data) return;

      if (frame.data.trim() === "[DONE]") {
        sawDoneMarker = true;
        return;
      }

      let event: Record<string, unknown> | null = null;
      try {
        event = asRecord(JSON.parse(frame.data));
      } catch {
        if (frame.eventName === "error") {
          terminalFailure = safeErrorText(frame.data);
        }
        return;
      }
      if (!event) return;

      const type = typeof event.type === "string" ? event.type : frame.eventName;
      if (type) eventTypes.add(type);

      const embeddedError = providerError(event);
      if (embeddedError || type === "error") {
        terminalFailure = embeddedError || "The provider emitted an SSE error event.";
        return;
      }

      if (type === "response.output_text.delta" && typeof event.delta === "string" && event.delta.length > 0) {
        sawOutputText = true;
      }
      if (type === "response.output_text.done" && typeof event.text === "string" && event.text.length > 0) {
        sawOutputText = true;
      }
      if (type === "response.completed") {
        sawCompleted = true;
        if (extractText(asRecord(event.response) || event).trim()) sawOutputText = true;
      }
      if (type === "response.failed" || type === "response.incomplete") {
        const responseObject = asRecord(event.response);
        const detail = responseObject ? providerError(responseObject) : null;
        const incomplete = responseObject ? asRecord(responseObject.incomplete_details) : null;
        const reason = typeof incomplete?.reason === "string" ? " (reason: " + incomplete.reason + ")" : "";
        terminalFailure = detail || "The provider emitted " + type + reason + ".";
      }
    };

    let buffer = "";
    try {
      while (!sawCompleted && !terminalFailure && !sawDoneMarker) {
        const result = await reader.read();
        if (result.done) break;

        buffer += decoder.decode(result.value, { stream: true });
        while (true) {
          const match = /\r?\n\r?\n/.exec(buffer);
          if (!match || match.index === undefined) break;
          const block = buffer.slice(0, match.index);
          buffer = buffer.slice(match.index + match[0].length);
          processBlock(block);
          if (sawCompleted || terminalFailure || sawDoneMarker) break;
        }
      }
      buffer += decoder.decode();
      if (buffer.trim() && !sawCompleted && !terminalFailure) processBlock(buffer);
    } finally {
      await reader.cancel().catch(() => undefined);
    }

    if (terminalFailure) {
      throw new Error(terminalFailure + " Events observed: " + ([...eventTypes].join(", ") || "none") + ".");
    }
    if (sawCompleted) {
      if (!sawOutputText) {
        throw new Error("The stream emitted response.completed but no assistant text. Events observed: " + ([...eventTypes].join(", ") || "none") + ".");
      }
      return {
        ok: true,
        message: "Responses SSE delivered assistant text and response.completed.",
        eventTypes: [...eventTypes]
      };
    }

    // Some OpenAI-compatible gateways terminate a valid stream with [DONE] instead
    // of the Open Responses response.completed event. Accept that only if text arrived.
    if (sawDoneMarker && sawOutputText) {
      return {
        ok: true,
        message: "Responses SSE delivered assistant text and the [DONE] terminator (gateway compatibility mode; response.completed was omitted).",
        eventTypes: [...eventTypes, "[DONE]"]
      };
    }

    throw new Error(
      "The SSE stream ended without a recognized terminal event or [DONE] after assistant text. Events observed: " +
      ([...eventTypes].join(", ") || "none") + "."
    );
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
