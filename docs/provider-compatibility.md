# Provider Compatibility and Reasoning Budgets

This document describes the behavior of the local Chat Completions compatibility bridge. It is intentionally explicit about what is translated, what is not translated, and which behaviors remain provider/model dependent.

## Choose the upstream protocol

Codex custom providers use the Responses wire protocol. This project supports two upstream modes:

| Upstream mode | When to use it | Request path |
|---|---|---|
| `responses` | The provider implements the OpenAI Responses API | The provider's `/responses` endpoint |
| `chat-completions` | The provider implements only the OpenAI Chat Completions API | The provider's `/chat/completions` endpoint, through the local bridge |

Set `CODEX_UPSTREAM_API=responses` or `CODEX_UPSTREAM_API=chat-completions` in the local `.env` file, or provide `--upstream-api` during setup.

An API described as "OpenAI-compatible" is not automatically compatible with both protocols. Confirm which endpoint and request/response shape the provider implements.

## Windows config warning: `windows.model` or `windows.model_provider`

Codex expects `model`, `model_provider`, and `model_reasoning_effort` at the top level of the user config. They must not be nested below `[windows]`. The `[windows]` table is reserved for Windows-specific settings such as the native sandbox implementation.

When you run `npm start -- reapply`, the config manager removes stale `model` and `model_provider` keys from `[windows]`, preserves other Windows settings, and writes the selected model/provider at the root. This removes the warnings without deleting valid `windows.sandbox` configuration.

## Auto-compaction for third-party providers

The generated Codex provider sets this capability for both direct Responses and Chat Completions bridge profiles:

```toml
[model_providers.<provider-id>.capabilities]
remote_compaction = "unsupported"
```

The value name is easy to misread: **automatic compaction remains enabled**. It means the upstream provider is not expected to implement Codex's remote compaction protocol. Codex uses its built-in summarization flow instead and asks the selected model to summarize context through an ordinary generation request. The compatibility bridge translates that normal request as usual when the upstream is Chat Completions.

This is important for gateways that implement ordinary Responses requests but reject Codex's `compaction_trigger` control item with HTTP 400. It also avoids depending on the legacy `/responses/compact` route. Compaction still consumes the configured model's normal input/output tokens and may incur the provider's normal charges.

Do not disable Codex's global `remote_compaction_v2` feature flag to work around this issue; that can select the legacy remote endpoint instead of the local fallback.

The context window and automatic compaction threshold are separate root-level Codex settings. Configure them only when the upstream model's documented limits are known:

```dotenv
CODEX_MODEL_CONTEXT_WINDOW=256k
CODEX_MODEL_AUTO_COMPACT_TOKEN_LIMIT=210k
```

For unknown model limits, use `auto` (or leave the variables unset); this deliberately omits the values rather than guessing a context size. The CLI also accepts `--context-window` and `--auto-compact-token-limit`. The threshold must be lower than a configured context window. These settings cannot make a provider accept an unsupported compaction request; `remote_compaction = "unsupported"` remains the important compatibility fallback.

After updating the project, run `npm start -- reapply` to refresh the saved Codex config without re-entering the API key, then restart Codex Desktop. Start a fresh conversation when testing: a thread already interrupted during compaction may remain in a failed state.

## Chat Completions bridge capability matrix

| Codex Responses feature | Bridge behavior |
|---|---|
| Text messages and instructions | Translated to Chat Completions messages |
| Text output | Converted to Responses message/output-text items |
| Image input | Translated when the upstream Chat Completions provider supports image content |
| Top-level function tools | Translated to Chat Completions function tools |
| Namespace-wrapped function tools | Flattened to provider-safe function names and restored to the original namespace/name on output |
| Function calls and function outputs | Translated in both directions |
| Streaming text | Chat SSE deltas become Responses text events |
| Streaming function calls | Chat tool-call deltas become Responses function-call events |
| JSON object / JSON schema output | Translated to Chat Completions `response_format` |
| Usage | Mapped when the upstream response includes usage |
| `previous_response_id` | Emulated with bounded in-memory message history |
| Hosted Responses tools (web search, file search, code interpreter, computer use, tool search) | Not translated; omitted from the upstream request, so those capabilities are unavailable in bridge mode |
| Freeform/custom tools nested inside a namespace | Not translated |
| Forced/required tool choice | Downgraded to Chat Completions `auto`; the model can still choose not to call a tool |

The namespace conversion is necessary because Responses API can group functions under a `namespace`, while conventional Chat Completions represents each function as a separate tool. The bridge encodes the namespace into the upstream function name (for example, `mcp__workspace__bash`) and uses the request's tool definitions to restore the original `namespace` and `name` when returning the Responses function call.

The bridge is a translation layer, not a full reimplementation of every Responses API feature. Provider support for tools, images, JSON schema, streaming, context length and parallel calls still varies.

## Reasoning and output-token budgets

### Setup probes

In Chat Completions mode, setup runs three small compatibility probes: plain inference, streaming text, and function calling. Each probe currently sends:

```json
{
  "max_tokens": 4096,
  "reasoning": {
    "effort": "minimal"
  }
}
```

The 4,096 value is an upper output-token ceiling for each probe, not a target that the model must consume. The `minimal` effort asks reasoning-capable models to use a small reasoning allocation. This is intended to leave room for visible text or a tool call while keeping setup checks bounded.

**The probe may still consume billable tokens.** The actual usage depends on the model, provider, prompt, routing and whether the provider exposes reasoning. Selecting a model advertised as free does not change the bridge's protocol behavior, and the project does not silently switch to a different model.

If the provider explicitly rejects the optional `reasoning` parameter as unsupported, the probe retries without `reasoning` and `reasoning_effort`, keeping the same 4,096-token ceiling. The retry is deliberately narrow: authentication failures, unavailable models, rate limits, timeouts and unrelated errors are not retried as though they were reasoning incompatibilities.

When the provider includes usage details, probe diagnostics can show:

- `completion_tokens`: total generated output tokens reported by Chat Completions.
- `completion_tokens_details.reasoning_tokens`: reasoning tokens, when the provider reports them.
- `visible`: the difference between completion tokens and reasoning tokens, when both values are available.

A response with `finish_reason: "length"`, no assistant text/tool call and all (or nearly all) completion tokens counted as reasoning strongly suggests that reasoning consumed the available output ceiling. Missing usage fields do not prove that no reasoning occurred; some providers do not expose reasoning-token counts.

### Runtime requests

The setup probe budget is **not** applied to ordinary Codex conversations.

At runtime, the bridge maps Codex Responses `max_output_tokens` to Chat Completions `max_tokens`, preserving the caller's limit. It does not multiply that value by a reasoning-effort percentage or silently enlarge it. Codex's nested `reasoning` object is forwarded when present; otherwise the top-level `reasoning_effort` shorthand is forwarded. When both are present, the nested `reasoning.effort` takes precedence to avoid conflicting effort settings.

OpenRouter's documentation describes approximate allocations for supported OpenAI-style reasoning models as percentages of the **total output ceiling**:

| Effort | Approximate reasoning allocation |
|---|---:|
| `minimal` | 10% |
| `low` | 20% |
| `medium` | 50% |
| `high` | 80% |
| `xhigh` / `max` | 95% |
| `none` | Reasoning disabled |

These are provider-side estimates for supported models, not a guarantee for every model or provider. Some providers map an effort level to their nearest supported level. Some non-reasoning models ignore the parameter, omit it from supported-model metadata or reject it.

The 1,024-token minimum and 128,000-token cap in OpenRouter's documented effort-to-budget formula are specific to its Anthropic reasoning implementation; they are not universal floors/caps for every model. The bridge does not force these limits on unknown providers.

Reasoning tokens count as output usage for providers that bill for them. Increasing an output ceiling can increase the amount of reasoning and visible output a model is allowed to generate. This is why the bridge preserves Codex's runtime limit instead of automatically inflating it.

### Token parameter note

The bridge currently emits Chat Completions `max_tokens` for broad compatibility with conventional gateways. OpenRouter's current Chat Completions API reference still accepts `max_tokens` but marks it deprecated in favor of `max_completion_tokens`. A provider that only accepts the newer field may require a provider-specific mapping in a future adapter update.

## Troubleshooting

### HTTP success, but no assistant text

Inspect `finish_reason` and any usage diagnostic.

- `finish_reason=length` with high reasoning-token usage and zero visible tokens: the output ceiling may have been consumed by reasoning.
- A response with no usage fields: the provider may not expose token details. Test the same request directly against the provider's documented endpoint.
- A provider error mentioning unsupported `reasoning`: the setup probe should retry once without that optional field. If the second attempt fails, inspect the second error rather than increasing the output ceiling blindly.

### Streaming probe fails

The streaming check requires an SSE response, at least one assistant text delta, and the Chat Completions `[DONE]` terminator. A provider using a non-standard streaming format may need a dedicated adapter.

### Function-calling probe fails

The function-calling check uses `tool_choice: "auto"` with a harmless test function. A model may choose to answer in text instead of calling the function, even when the provider accepts tools. This is a compatibility signal, not proof that every tool schema or every Codex tool call will work.

## References

- [Codex provider compaction capability](https://github.com/openai/codex/blob/main/codex-rs/model-provider-info/src/capabilities.rs)
- [Codex compaction task dispatch](https://github.com/openai/codex/blob/main/codex-rs/core/src/tasks/compact.rs)
- [OpenAI API compaction guide](https://developers.openai.com/api/docs/guides/compaction)
- [OpenRouter Chat Completions API reference](https://openrouter.ai/docs/api/api-reference/chat/send-chat-completion-request)
- [OpenRouter reasoning tokens guide](https://openrouter.ai/docs/guides/best-practices/reasoning-tokens)
- [OpenAI Responses API guide](https://platform.openai.com/docs/api-reference/responses)
