# Codex 3P Automation

A Windows-first provider manager for OpenAI Codex Desktop. It supports providers that implement the OpenAI Responses API directly, plus a local compatibility bridge for OpenAI-compatible Chat Completions gateways such as a local 9Router instance.

## What it does

- Configures a custom Codex provider in `%USERPROFILE%\\.codex\\config.toml`.
- Stores the provider API key as a Windows DPAPI-encrypted file under `%LOCALAPPDATA%\\Codex3PAutomation`.
- Uses Codex's supported command-backed provider authentication (`model_providers.<id>.auth.command`) to supply a Bearer token at runtime.
- Tests the selected upstream protocol (Responses or Chat Completions) before changing Codex configuration.
- Starts a loopback-only Responses-to-Chat-Completions bridge when the selected upstream only exposes Chat Completions.
- Translates text and image input, function tools (including Codex namespace-wrapped functions), tool-call results, non-streaming output, SSE text/tool-call streaming, and in-memory `previous_response_id` conversation context, plus proxy-managed V2 remote compaction.
- Creates a byte-for-byte baseline backup and supports guarded restore.
- Launches the installed Codex Desktop app when it can be discovered.

The API key is never written to `config.toml`, source control, command-line arguments, or application logs.

## Provider compatibility at a glance

| Upstream API | How Codex connects | Supported through this project |
|---|---|---|
| OpenAI Responses API | Codex connects directly to the configured provider | The provider's own Responses implementation determines feature support |
| OpenAI Chat Completions API | Codex connects to the local Responses bridge | Text, image input, function tools, namespace-wrapped function tools, function calls/results, JSON output formats, streaming, conversation continuation, and experimental proxy-managed V2 remote compaction |

A provider being described as "OpenAI-compatible" is not sufficient by itself. The API shape must match the selected upstream protocol. In Chat Completions mode the local bridge makes the provider look like a Responses endpoint to Codex; it does not make every Responses-only feature available upstream.

## Requirements

- Windows 10/11
- Node.js 22.12 or newer
- Codex Desktop installed
- An API key for a provider that implements either OpenAI Responses API or Chat Completions
- Network access to the provider endpoint

## Quick start

```powershell
git clone -b feat/core-provider-manager https://github.com/val-alpha/codex-3p-automation.git
cd codex-3p-automation
npm install
npm run build
npm start
```

On first run, `npm start` opens the setup wizard. After a provider is configured, running `npm start` again validates the saved profile and launches Codex Desktop. Use `npm start -- setup` to change provider settings.

The setup wizard defaults to **9Router** at `http://localhost:20128/v1` and selects `chat-completions`. It does not hard-code a model ID: copy an exact model ID from the local 9Router dashboard or `GET http://localhost:20128/v1/models`, then set `CODEX_MODEL` in `.env` or pass `--model` during setup. The 9Router API key comes from its local dashboard. Choose `CODEX_UPSTREAM_API=responses` only when intentionally using a provider that implements the Responses API directly. An explicit `--model` or `--upstream-api` value overrides the matching environment setting. If no model is configured, the wizard asks for one.

For `responses`, the app tests `POST /responses` directly. For `chat-completions`, it tests `POST /chat/completions` (text, SSE, and function calling), then configures Codex to use a local bridge at `http://127.0.0.1:8765/v1`. The bridge translates Codex Responses requests and responses to/from Chat Completions. The API key is still entered via a masked prompt, encrypted with Windows DPAPI, and supplied to the local bridge through Codex's command-backed auth helper. The bridge binds only to loopback and forwards the Authorization token to the upstream provider.

The Chat Completions bridge preserves text, image input, function tool definitions, namespace-wrapped function tools, function calls/results, streaming (including streamed tool calls), JSON/JSON-schema output formats, and in-memory `previous_response_id` context while the bridge process stays running. Codex namespace tools are flattened into provider-compatible function names for the upstream request and mapped back to their original namespace/name when the response returns. Freeform/custom tools inside a namespace and hosted Responses tools such as web search, file search, code interpreter, and computer use are not translated. It degrades Responses forced/required tool selection to Chat Completions `auto` because some model routes only support `auto`. This is a compatibility layer, not a guarantee that every Responses API feature is available on every Chat Completions model.
### Proxy-managed remote compaction (Chat Completions mode)

For Chat Completions profiles, the generated Codex provider advertises `capabilities.remote_compaction = "v2"`. The local bridge handles the final `compaction_trigger` input item, sends the conversation to the configured upstream model with a dedicated state-compaction prompt, and returns a Responses `compaction` output item. The item's `encrypted_content` is a proxy-owned AES-256-GCM envelope containing the compacted message state; it is not fabricated OpenAI ciphertext. The encryption key is stored under the application's data directory and protected with Windows DPAPI (with restrictive file permissions on platforms without DPAPI), so compaction items can survive a proxy restart. When Codex sends that item back on a later request, the proxy decrypts it and restores the compacted context before forwarding the new turn.

The compaction summary prompt asks the model to preserve the user's goal, system/developer constraints, technical decisions, exact identifiers and paths, tool results, test outcomes, errors, and unfinished work. The proxy keeps system/developer messages separately and stores the compacted state under the proxy's existing in-memory conversation store. Streaming compaction requests receive a Responses SSE lifecycle as well.

**Important compatibility boundary:** this implementation has automated proxy-level tests for trigger handling, encrypted-state round trips, and SSE framing, but it has not yet been smoke-tested against Codex Desktop's real V2 compaction trigger/round-trip behavior. Treat it as experimental until that live test passes. The conversation store for ordinary `previous_response_id` continuation is process-local and is cleared on restart; compacted state can be restored from the encrypted compaction item because its key is persisted locally. Keep the managed proxy running for uninterrupted ordinary continuation. Direct Responses profiles continue to advertise `remote_compaction = "unsupported"` and use Codex's local summarization path.

## Commands

```powershell
npm start -- setup
npm start -- status
npm start -- test
npm start -- test --tools
npm start -- reapply
npm start -- launch
npm start -- proxy-stop
npm start -- restore
npm start -- restore --force
```

Use `npm run dev -- <command>` while developing.

### Configure the model through `.env`

The upstream model ID is environment-driven and is not hard-coded in the CLI. Start by copying the template:

```powershell
Copy-Item .env.example .env
notepad .env
```

Set the model and upstream protocol you want to use:

```dotenv
# Set this to an exact model ID shown by your local 9Router instance.
CODEX_MODEL=
CODEX_UPSTREAM_API=chat-completions
CODEX_PROXY_PORT=8765
CODEX_MODEL_CONTEXT_WINDOW=auto
CODEX_MODEL_AUTO_COMPACT_TOKEN_LIMIT=auto
```

Then run setup:

```powershell
npm start -- setup --name "9Router" --provider-id 9router --base-url "http://localhost:20128/v1" --upstream-api chat-completions --reasoning high
```

The wizard uses `CODEX_MODEL` and `CODEX_UPSTREAM_API` as prompt defaults. You can also pass `--model <id>` or `--upstream-api <mode>` explicitly. `.env` is local-only and ignored by Git; do not put API keys in it. For 9Router, use the gateway API key shown in its local dashboard, not an upstream provider key. The provider API key is always entered through the hidden prompt. The setup probes use the selected model and selected API mode; they do not silently switch to a paid default.

To use a provider that implements Responses directly, set `CODEX_UPSTREAM_API=responses`. To use a Chat Completions-only model, set `CODEX_UPSTREAM_API=chat-completions`.

### Context window and auto-compaction settings

The setup command accepts `--context-window` and `--auto-compact-token-limit`; the matching environment variables are `CODEX_MODEL_CONTEXT_WINDOW` and `CODEX_MODEL_AUTO_COMPACT_TOKEN_LIMIT`. Values accept integers or `k`/`m` suffixes (for example `256k`, `1m`) and `auto`.

`auto` is the recommended default for unknown models: it omits the corresponding root-level setting and lets Codex use its own model/provider metadata. Do not assume every third-party model has a 1M context window. Only enter numeric values confirmed by the upstream model documentation. If both are numeric, the auto-compact threshold must be lower than the context window. Codex may clamp the threshold according to its own effective context-window rules.

Example for a model whose documented context is 256k:

```powershell
npm start -- setup --context-window 256k --auto-compact-token-limit 210k
```

The generated `config.toml` places `model_context_window` and `model_auto_compact_token_limit` at the top level, never under `[model_providers.*]` or `[windows]`. `npm start -- status` reports the saved values and whether the config matches the active profile.

### Reasoning and output-token budgets

In Chat Completions mode, setup probes use a bounded `max_tokens: 4096` and request `reasoning.effort: "minimal"`. The probes use the same selected model you configured; the 4,096-token ceiling is a probe-only limit and does not set the model's normal Codex conversation budget.

Reasoning tokens count against the total output ceiling on providers that implement reasoning this way. A small output limit can therefore be spent on reasoning before any visible text or tool call is returned. When a provider includes token usage details, failed probes report completion and reasoning token counts to help diagnose that case.

Reasoning is not implemented uniformly by all OpenAI-compatible providers. If a provider explicitly rejects the optional `reasoning` request field, setup retries the probe without that field while keeping the 4,096-token ceiling. The retry is only for an explicit unsupported-parameter error; other authentication, model, rate-limit, or server failures are not hidden.

At runtime, the bridge preserves the output-token ceiling sent by Codex: Responses `max_output_tokens` becomes Chat Completions `max_tokens`. The bridge forwards Codex's reasoning effort when supplied, without multiplying the token ceiling by an effort percentage. OpenRouter's published effort ratios are approximate provider-side allocations for models that support them, not a universal rule for every model. Reasoning usage may be billable depending on the upstream provider.

See [the architecture notes](docs/architecture.md#reasoning-and-token-budgets) and [provider compatibility guide](docs/provider-compatibility.md).
### Custom provider endpoints

```powershell
npm start -- setup --name "My Gateway" --provider-id my-gateway --base-url https://gateway.example/v1 --model vendor/model-id --upstream-api responses

# For a Chat Completions-only provider, set CODEX_UPSTREAM_API=chat-completions in .env
```

API keys are only accepted through the masked prompt, not command-line flags.

## Codex Desktop limitations

- This uses Codex's custom provider configuration, not binary patching or a fake ChatGPT login.
- Codex Desktop must be restarted to read changed config. The launcher does not silently terminate an existing process.
- Some Desktop builds show a generic `Custom` label instead of the upstream model name. The configured model is still the default for new conversations; the picker is controlled by Codex and is not patched here.
- Existing threads may retain their original provider. Start a new conversation after applying a provider.
- Reasoning behavior, image support, context limits and model-specific features still depend on the upstream implementation. The Chat Completions bridge supports ordinary and namespace-wrapped function tools, but not hosted Responses tools such as web search, file search, code interpreter, or computer use. Custom/freeform tools inside namespaces are not translated. `previous_response_id` context is held in memory and is lost when the bridge process stops.
- If a future Codex release rejects the config, use `restore` and check the current Codex config schema before retrying.

## Auto-compaction with third-party providers

The generated Codex provider sets `capabilities.remote_compaction = "unsupported"`. This **does not turn off auto-compact**. It tells Codex to use its built-in summarization flow instead of sending the provider's API a Codex-specific remote compaction request. The selected model still performs the summary through an ordinary generation request, so compaction uses the provider's normal context/output limits and may incur normal token charges.

This setting is applied for both direct Responses and Chat Completions bridge profiles. After updating an existing installation, run `npm start -- reapply` to refresh the saved provider config without re-entering the API key, restart Codex Desktop, and test in a new conversation. See [the architecture notes](docs/architecture.md#auto-compaction-for-third-party-providers) and [provider compatibility guide](docs/provider-compatibility.md#auto-compaction-for-third-party-providers).

## Security model

The key is encrypted with Windows DPAPI for the current Windows user and decrypted only by a local PowerShell helper when Codex requests a provider token. The credential and helper files live in the user's Local AppData directory. In Chat Completions mode, Codex sends that Bearer token to the bridge over loopback HTTP; the bridge forwards it to the configured upstream provider and never logs it. The bridge binds to `127.0.0.1`, not a LAN/public interface. DPAPI is user-scoped at-rest protection, not protection against malware or another process running as the same user.

The app backs up the original `config.toml` before first application. Restore refuses to overwrite a file that changed since application unless `--force` is supplied. See [SECURITY.md](SECURITY.md).
