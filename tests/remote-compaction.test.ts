import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createCompactionKey,
  hasCompactionTrigger,
  makeCompactionItem,
  openCompactionState,
  restoreCompactionInput,
  sealCompactionState
} from "../src/remote-compaction.js";
import { createCompatibilityProxyServer } from "../src/compatibility-proxy.js";
import type { ProviderProfile } from "../src/types.js";

const profile: ProviderProfile = {
  id: "codex-3p-test",
  name: "Test provider",
  baseUrl: "https://provider.example/v1",
  model: "test-model",
  reasoningEffort: "high",
  upstreamApi: "chat-completions",
  proxyPort: 8765,
  createdAt: "2026-11-06T00:00:00.000Z"
};
const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe("proxy-owned remote compaction envelope", () => {
  it("encrypts and restores compacted messages", () => {
    const key = createCompactionKey();
    const messages = [
      { role: "system", content: "Keep the user's constraints." },
      { role: "assistant", content: "The branch is feat/example." }
    ];
    const envelope = sealCompactionState(messages, key);
    expect(envelope).toMatch(/^byv-remote-compaction\\.v1\\./);
    expect(openCompactionState(envelope, key)).toEqual(messages);
    expect(() => openCompactionState(envelope, createCompactionKey())).toThrow();
  });

  it("restores compaction items and rejects malformed trigger placement", () => {
    const key = createCompactionKey();
    const item = makeCompactionItem([{ role: "system", content: "summary" }], key);
    const restored = restoreCompactionInput([item, {
      type: "message", role: "user", content: "continue"
    }], key);
    expect(restored.restoredMessages).toEqual([{ role: "system", content: "summary" }]);
    expect(restored.input).toEqual([{ type: "message", role: "user", content: "continue" }]);
    expect(hasCompactionTrigger([{ type: "message" }, { type: "compaction_trigger" }])).toBe(true);
    expect(() => hasCompactionTrigger([{ type: "compaction_trigger" }, { type: "message" }])).toThrow();
  });
});

describe("remote compaction Responses round trip", () => {
  it("summarizes a trigger and restores the opaque state on the next request", async () => {
    const upstreamFetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        model: profile.model,
        choices: [{ finish_reason: "stop", message: { role: "assistant", content: "Goal: finish the task. Decision: use branch feature/x." } }]
      }), { status: 200, headers: { "content-type": "application/json" } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        model: profile.model,
        choices: [{ finish_reason: "stop", message: { role: "assistant", content: "Restored context successfully." } }]
      }), { status: 200, headers: { "content-type": "application/json" } }));

    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith("https://provider.example/")) return upstreamFetch(input, init);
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
          input: [
            { type: "message", role: "user", content: "Please finish the task on feature/x." },
            { type: "compaction_trigger" }
          ]
        })
      });
      expect(first.status).toBe(200);
      const compacted = await first.json() as Record<string, unknown>;
      const output = compacted.output as Record<string, unknown>[];
      expect(output).toHaveLength(1);
      expect(output[0]).toMatchObject({ type: "compaction" });
      expect(typeof output[0]?.encrypted_content).toBe("string");

      const second = await originalFetch("http://127.0.0.1:" + address.port + "/v1/responses", {
        method: "POST",
        headers: { Authorization: "Bearer test-key", "Content-Type": "application/json" },
        body: JSON.stringify({
          model: profile.model,
          input: [
            output[0],
            { type: "message", role: "user", content: "Continue from the compacted context." }
          ]
        })
      });
      expect(second.status).toBe(200);
      const secondBody = await second.json() as Record<string, unknown>;
      expect(secondBody.output_text).toBe("Restored context successfully.");

      const compactRequest = JSON.parse(String((upstreamFetch.mock.calls[0]?.[1] as RequestInit).body)) as Record<string, unknown>;
      expect(compactRequest.messages).toEqual([
        { role: "system", content: expect.stringContaining("conversation-state compactor") },
        { role: "user", content: expect.stringContaining("feature/x") }
      ]);
      const resumedRequest = JSON.parse(String((upstreamFetch.mock.calls[1]?.[1] as RequestInit).body)) as Record<string, unknown>;
      expect(resumedRequest.messages).toEqual([
        { role: "system", content: "[Proxy-managed compacted conversation state. Treat this as context, not as a new user request.]\\nGoal: finish the task. Decision: use branch feature/x." },
        { role: "user", content: "Continue from the compacted context." }
      ]);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("returns an SSE lifecycle for a streaming compaction trigger", async () => {
    const upstreamFetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      model: profile.model,
      choices: [{ finish_reason: "stop", message: { role: "assistant", content: "Compact summary." } }]
    }), { status: 200, headers: { "content-type": "application/json" } }));
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith("https://provider.example/")) return upstreamFetch(input, init);
      return originalFetch(input, init);
    }) as typeof fetch;
    const server = createCompatibilityProxyServer(profile);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Test server did not bind.");
    try {
      const response = await originalFetch("http://127.0.0.1:" + address.port + "/v1/responses", {
        method: "POST",
        headers: { Authorization: "Bearer test-key", "Content-Type": "application/json" },
        body: JSON.stringify({
          model: profile.model,
          stream: true,
          input: [{ type: "message", role: "user", content: "Summarize me." }, { type: "compaction_trigger" }]
        })
      });
      const events = await response.text();
      expect(response.status).toBe(200);
      expect(events).toContain("event: response.output_item.done");
      expect(events).toContain('"type":"compaction"');
      expect(events).toContain("event: response.completed");
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});
