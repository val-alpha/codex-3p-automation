# Architecture

## Runtime flow

1. The CLI loads an optional project `.env`, then resolves `CODEX_MODEL` and `CODEX_UPSTREAM_API`. A CLI `--model` or `--upstream-api` option overrides the environment; otherwise setup prompts when the model is missing.
2. The CLI collects the provider endpoint and API key. The API key is encrypted by Windows DPAPI under `%LOCALAPPDATA%\\Codex3PAutomation\\credentials`.
3. A PowerShell token helper decrypts the key for the current Windows user when Codex calls `auth.command`.
4. In Responses mode, the app probes the upstream Responses API for inference, SSE and function calling, then points Codex directly at the upstream API.
5. In Chat Completions mode, the app probes `/chat/completions` for inference, SSE and tool calls, then points Codex at `http://127.0.0.1:<CODEX_PROXY_PORT>/v1`. The detached local bridge receives Codex Responses requests, translates messages, output controls and function tools to Chat Completions, forwards the Bearer token supplied by the auth helper, and converts ordinary and streamed text/tool calls back to Responses output items and events. Namespace-wrapped Codex functions are flattened to provider-compatible function names on the upstream request and restored to their original `namespace` and `name` on the response.
6. The bridge keeps a bounded, in-memory mapping of generated `response.id` values to Chat message history so subsequent `previous_response_id` requests can continue tool and conversation turns. This state is lost when the bridge stops.
7. The config manager merges the provider into `CODEX_HOME/config.toml`, sets the selected model as default, and records a baseline backup and restore state. Codex Desktop starts after the bridge is healthy.

## Config normalization on Windows

The config generator treats `model`, `model_provider`, and `model_reasoning_effort` as root-level Codex settings. When reapplying a saved provider, it removes stale `model` and `model_provider` entries found inside `[windows]` because Codex interprets those as `windows.model` and `windows.model_provider` and ignores them. Other `[windows]` settings, including valid sandbox settings, are preserved.

## Codex provider shape

The generated provider uses:

- `wire_api = "responses"`
- `base_url` set to the upstream API root for Responses providers, or the loopback bridge root (`http://127.0.0.1:<port>/v1`) for Chat Completions providers
- `auth.command` for command-backed Bearer credentials
- `auth.command` is used without `env_key`, `experimental_bearer_token`, or `requires_openai_auth` (these auth mechanisms must not be combined)
- `supports_websockets = false`
- `supports_standalone_web_search = false`
- `capabilities.remote_compaction = "unsupported"` so Codex uses its built-in local summarization flow instead of sending a provider-specific remote compaction request.

Codex's current schema defines `auth.command`, `args`, `timeout_ms`, `refresh_interval_ms`, and `cwd`. The helper is invoked directly by Codex; the API key is not stored in TOML.

## Auto-compaction for third-party providers

The generated custom provider explicitly sets:

```toml
[model_providers.<provider-id>.capabilities]
remote_compaction = "unsupported"
```

Despite the enum name, this does **not** disable automatic or manual compaction. It tells Codex that the upstream provider does not implement Codex's remote compaction protocol. Codex therefore uses its built-in summarization path: it sends a normal model request containing the compaction prompt, then installs the resulting summary into the conversation history. In Chat Completions mode, that ordinary Responses request continues through the local compatibility bridge; in direct Responses mode, it goes to the configured provider.

This avoids sending a `compaction_trigger` item to third-party endpoints that accept ordinary Responses requests but do not implement Codex remote compaction V2. It also avoids relying on the legacy `/responses/compact` endpoint. The model still needs to accept normal generation requests, and compaction uses the configured model/provider's ordinary token limits and billing.

Do not set the global `remote_compaction_v2` feature flag to false as a workaround: that selects the legacy remote-compaction path rather than Codex's supported local fallback. Use `npm start -- reapply` to regenerate the managed provider block from the saved profile without re-entering the API key; the command retains the existing encrypted credential and refuses to overwrite external config edits.

## Reasoning and token budgets

- The three Chat Completions setup probes (plain inference, streaming text, and function calling) use a bounded `max_tokens: 4096` ceiling and request `reasoning.effort: "minimal"`. This is a probe-only budget; it does not change the output ceiling of normal Codex conversations.
- If the provider explicitly rejects the optional reasoning parameter as unsupported, a probe retries once without `reasoning`/`reasoning_effort` while preserving the 4,096-token ceiling. Authentication errors, missing models, rate limits, timeouts and other failures are not retried with altered request semantics.
- The probes report `completion_tokens` and `completion_tokens_details.reasoning_tokens` when the provider includes them. When a response ends with `finish_reason: "length"` and contains no assistant text/tool call, the diagnostic explains that reasoning may have consumed the output ceiling. Usage diagnostics are conditional on upstream usage data being present.
- At runtime, the bridge maps Responses `max_output_tokens` (or legacy `max_tokens`) to Chat Completions `max_tokens`, preserving the caller's requested ceiling. It does not calculate a larger limit from effort percentages. It forwards the Codex `reasoning` object when present; otherwise it forwards `reasoning_effort` as the shorthand. If both are present, the nested `reasoning.effort` takes precedence so the gateway does not receive conflicting values.
- OpenRouter documents approximate effort allocation for supported OpenAI-style reasoning models: `minimal` 10%, `low` 20%, `medium` 50%, `high` 80%, and `xhigh`/`max` 95% of the total output limit. `none` disables reasoning. These are provider-side allocation estimates, not a universal percentage guarantee for all models. Some providers map effort values to their nearest supported level; non-reasoning models may omit or reject the parameter.
- OpenRouter's current Chat Completions schema still accepts `max_tokens` but marks it deprecated in favor of `max_completion_tokens`. This bridge currently uses the broadly implemented `max_tokens` field for compatibility; a provider that only accepts the newer field may need a provider-specific mapping.
- The 1,024-token minimum and 128,000-token cap in OpenRouter's documented effort-to-budget formula apply to the Anthropic reasoning implementation. They are not universal limits, so the bridge does not force that floor or cap on unknown models/providers.
- Reasoning tokens count as output tokens for billing on providers that charge for them. Raising an output ceiling can increase the amount of reasoning and final text generated, so the bridge does not silently raise it.

## Configuration ownership and restore

The first application records the exact pre-existing config bytes and whether the file existed. A SHA-256 fingerprint is stored for the last generated file. Subsequent operations refuse to overwrite unexpected external edits. Restore also checks this fingerprint and requires `--force` to overwrite a config changed after application.

TOML comments and whitespace are not preserved when the file is parsed and reserialized. The original bytes remain in the backup and are restored byte-for-byte.

## Deliberate limits

- Setup and DPAPI credential storage are Windows-first; the pure translation and proxy tests run in CI on Windows and Ubuntu.
- Direct Responses providers are passed through unchanged. Chat Completions-only providers use a local adapter.
- The bridge translates text and image input parts, top-level function tools, namespace-wrapped function tools, function-call outputs, ordinary response objects, SSE text and streamed tool-call deltas, usage, JSON/JSON-schema response formats, and `previous_response_id` conversation context. It does not translate freeform/custom tools nested inside namespaces.
- Built-in/hosted Responses tools (for example web search, file search, code interpreter, computer use, and server-side tool search) are not translated to Chat Completions. They are omitted from upstream Chat Completions requests; the corresponding capability is therefore unavailable in bridge mode. The Codex provider advertises standalone web search as disabled.
- Responses `required` and forced-function tool selection are downgraded to Chat Completions `auto` to accommodate upstream model routes that only advertise automatic tool choice. The model may still choose not to call a tool.
- `previous_response_id` context is bounded and stored in memory only. Restarting the proxy clears it; start a new Codex conversation after restarting the proxy.
- The bridge does not guarantee parity for every Responses API feature or every Codex Desktop build. Live model/provider testing and a Codex Desktop end-to-end smoke test are still required.
- Codex Desktop model-picker presentation remains owned by Codex. This project does not patch its binaries or internal app data.


## Context window and automatic compaction configuration

The CLI resolves `--context-window` / `--auto-compact-token-limit` before the corresponding `CODEX_MODEL_CONTEXT_WINDOW` / `CODEX_MODEL_AUTO_COMPACT_TOKEN_LIMIT` environment values. Token counts accept plain integers and `k`/`m` suffixes. `auto` (and an unset variable) means the setting is omitted from the generated config so Codex can use model/provider metadata; the tool does not assume a universal 1,000,000-token context window.

When explicitly configured, `model_context_window` and `model_auto_compact_token_limit` are written as numeric **top-level** Codex settings. They are not provider-table capabilities. If both values are set, the threshold must be lower than the context window. The Codex runtime remains responsible for applying its effective-window/clamping behavior.

The saved profile stores both values. `status` displays them, `reapply` retains saved values unless the matching environment variable is explicitly set (including `auto` to clear a value), and the config consistency check detects drift. This lets users adjust compaction settings and reapply without entering the API key again. Invalid values fail before provider credentials or Codex config are changed.
