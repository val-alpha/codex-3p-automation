# Architecture

## Runtime flow

1. The CLI loads an optional project `.env` via Node's built-in environment-file loader, then resolves the upstream model from an explicit `--model` option, `CODEX_MODEL`, or an interactive prompt in that order. No model ID is embedded as a CLI default. The CLI then collects the provider endpoint and API key.
2. The key is encrypted by Windows DPAPI and stored below `%LOCALAPPDATA%\\Codex3PAutomation\\credentials`.
3. A PowerShell token helper is written locally. It reads the DPAPI ciphertext, decrypts it for the current Windows user, and writes the token to stdout.
4. The connection tester requires non-streaming assistant text, an SSE stream that returns assistant text and terminates with response.completed (or, for compatible gateways, [DONE]), and a function-call response before Codex config is changed. The function probe exposes one basic non-strict JSON-schema function, leaves `tool_choice` unset (Responses API default: `auto`), and validates the returned function name and JSON arguments to avoid relying on provider-specific forced-tool selection. Probe requests use minimal reasoning and a 256-token output cap to avoid spending an unnecessarily large reasoning budget during setup; incomplete responses report the provider's incomplete reason and reasoning-token usage when available. OpenRouter-wrapped upstream errors include provider/upstream detail in diagnostics with credential-like strings redacted. It accepts the SSE event name from the event: frame header when a gateway omits type from the JSON payload, and flushes a final unterminated frame. An HTTP 200 with no assistant text is a failure.
5. The config manager merges the custom provider into `CODEX_HOME/config.toml`, sets it as the default provider/model, and writes an audit backup plus restore state.
6. Codex Desktop starts and invokes the token helper when provider authentication is needed.

## Codex provider shape

The generated provider uses:

- `wire_api = "responses"`
- `base_url` set to the API root (for OpenRouter: `https://openrouter.ai/api/v1`)
- `auth.command` for command-backed Bearer credentials
- `auth.command` is used without `env_key`, `experimental_bearer_token`, or `requires_openai_auth` (these auth mechanisms must not be combined)
- `supports_websockets = false`
- `supports_standalone_web_search = false`

Codex's current schema defines `auth.command`, `args`, `timeout_ms`, `refresh_interval_ms`, and `cwd`. The helper is invoked directly by Codex; the API key is not stored in TOML.

## Configuration ownership and restore

The first application records the exact pre-existing config bytes and whether the file existed. A SHA-256 fingerprint is stored for the last generated file. Subsequent operations refuse to overwrite unexpected external edits. Restore also checks this fingerprint and requires `--force` to overwrite a config changed after application.

TOML comments and whitespace are not preserved when the file is parsed and reserialized. The original bytes remain in the backup and are restored byte-for-byte.

## Deliberate limits in this MVP

- Windows is the supported runtime because the credential backend relies on DPAPI.
- OpenRouter and other OpenAI Responses-compatible HTTP endpoints are supported. Chat Completions and Anthropic Messages require separate adapters and are not silently translated.
- The provider and model are not hard-coded; any upstream that implements the OpenAI Responses API and passes the live probes can be configured. The tool-call probe is a compatibility test, not a guarantee that every Codex tool, model feature, or Desktop surface works with every provider. Chat Completions-only and Anthropic Messages-only APIs still need a translation adapter because Codex sends Responses API requests.
- Codex Desktop model-picker presentation remains owned by Codex. This project does not patch its binaries or internal app data.
