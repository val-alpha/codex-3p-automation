# Architecture

## Runtime flow

1. The CLI loads an optional project `.env`, then resolves `CODEX_MODEL` and `CODEX_UPSTREAM_API`. A CLI `--model` or `--upstream-api` option overrides the environment; otherwise setup prompts when the model is missing.
2. The CLI collects the provider endpoint and API key. The API key is encrypted by Windows DPAPI under `%LOCALAPPDATA%\\Codex3PAutomation\\credentials`.
3. A PowerShell token helper decrypts the key for the current Windows user when Codex calls `auth.command`.
4. In Responses mode, the app probes the upstream Responses API for inference, SSE and function calling, then points Codex directly at the upstream API.
5. In Chat Completions mode, the app probes `/chat/completions` for inference, SSE and tool calls, then points Codex at `http://127.0.0.1:<CODEX_PROXY_PORT>/v1`. The detached local bridge receives Codex Responses requests, translates them to Chat Completions, forwards the Bearer token supplied by the auth helper, and converts the response (including streamed text and tool calls) back to Responses events.
6. The bridge keeps a bounded, in-memory mapping of generated `response.id` values to Chat message history so subsequent `previous_response_id` requests can continue tool and conversation turns. This state is lost when the bridge stops.
7. The config manager merges the provider into `CODEX_HOME/config.toml`, sets the selected model as default, and records a baseline backup and restore state. Codex Desktop starts after the bridge is healthy.

## Codex provider shape

The generated provider uses:

- `wire_api = "responses"`
- `base_url` set to the upstream API root for Responses providers, or the loopback bridge root (`http://127.0.0.1:<port>/v1`) for Chat Completions providers
- `auth.command` for command-backed Bearer credentials
- `auth.command` is used without `env_key`, `experimental_bearer_token`, or `requires_openai_auth` (these auth mechanisms must not be combined)
- `supports_websockets = false`
- `supports_standalone_web_search = false`

Codex's current schema defines `auth.command`, `args`, `timeout_ms`, `refresh_interval_ms`, and `cwd`. The helper is invoked directly by Codex; the API key is not stored in TOML.

## Configuration ownership and restore

The first application records the exact pre-existing config bytes and whether the file existed. A SHA-256 fingerprint is stored for the last generated file. Subsequent operations refuse to overwrite unexpected external edits. Restore also checks this fingerprint and requires `--force` to overwrite a config changed after application.

TOML comments and whitespace are not preserved when the file is parsed and reserialized. The original bytes remain in the backup and are restored byte-for-byte.

## Deliberate limits

- Setup and DPAPI credential storage are Windows-first; the pure translation and proxy tests run in CI on Windows and Ubuntu.
- Direct Responses providers are passed through unchanged. Chat Completions-only providers use a local adapter.
- The bridge currently translates text, image input parts, function tools, function-call outputs, ordinary response objects, SSE text deltas, usage, and `previous_response_id` conversation context.
- Built-in Responses tools (for example web search, file search, computer use, or other server-side tools) are not translated. The Codex provider advertises standalone web search as disabled.
- Responses `required` and forced-function tool selection are downgraded to Chat Completions `auto` to accommodate upstream model routes that only advertise automatic tool choice. The model may still choose not to call a tool.
- `previous_response_id` context is bounded and stored in memory only. Restarting the proxy clears it; start a new Codex conversation after restarting the proxy.
- The bridge does not guarantee parity for every Responses API feature or every Codex Desktop build. Live model/provider testing and a Codex Desktop end-to-end smoke test are still required.
- Codex Desktop model-picker presentation remains owned by Codex. This project does not patch its binaries or internal app data.

