import type { ConnectionTestResult, ProviderProfile } from "./types.js";

export function normalizeBaseUrl(value: string): string {
  const trimmed = value.trim().replace(/\/+$/, "");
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
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && ["localhost", "127.0.0.1", "::1"].includes(hostname))) {
    throw new Error("Base URL must use HTTPS (HTTP is allowed only for localhost).");
  }
  return trimmed;
}

export function getResponsesEndpoint(baseUrl: string): string {
  const normalized = normalizeBaseUrl(baseUrl);
  return normalized.endsWith("/responses") ? normalized : `${normalized}/responses`;
}

function extractText(payload: Record<string, unknown>): string {
  if (typeof payload.output_text === "string") return payload.output_text;
  const output = payload.output;
  if (!Array.isArray(output)) return "";
  const chunks: string[] = [];
  for (const item of output) {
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
): Promise<{ response: Response; payload: Record<string, unknown> | null }> {
  const endpoint = getResponsesEndpoint(profile.baseUrl);
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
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
    // Keep non-JSON error bodies available for a bounded, redacted diagnostic.
  }

  if (!response.ok) {
    const message =
      (payload?.error && typeof payload.error === "object" && "message" in payload.error &&
        typeof (payload.error as { message?: unknown }).message === "string"
        ? (payload.error as { message: string }).message
        : raw) || response.statusText;
    throw new Error(`HTTP ${response.status}: ${safeErrorText(message)}`);
  }

  if (!payload) {
    throw new Error("The endpoint returned a successful status but the response body was not valid JSON.");
  }
  return { response, payload };
}

export async function testResponsesConnection(
  profile: ProviderProfile,
  apiKey: string
): Promise<ConnectionTestResult> {
  const endpoint = getResponsesEndpoint(profile.baseUrl);
  try {
    const { response, payload } = await postResponses(profile, apiKey, {
      model: profile.model,
      input: "Reply with exactly the text OK.",
      max_output_tokens: 64,
      store: false,
      stream: false
    });
    const text = extractText(payload ?? {});
    if (typeof payload?.error === "object" && payload.error !== null) {
      throw new Error("The provider returned an API error in a successful HTTP response.");
    }
    return {
      ok: true,
      status: response.status,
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
    const { payload } = await postResponses(profile, apiKey, {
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

    const output = payload?.output;
    const found = Array.isArray(output) && output.some((item) => {
      if (!item || typeof item !== "object") return false;
      const candidate = item as Record<string, unknown>;
      return candidate.type === "function_call" && candidate.name === functionName;
    });
    return found
      ? { ok: true, message: "The model returned the required Responses API function_call item." }
      : { ok: false, message: "The request succeeded, but no function_call item was returned. The provider/model may not support this tool schema or forced tool choice." };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : "Unknown tool-call compatibility error."
    };
  }
}
