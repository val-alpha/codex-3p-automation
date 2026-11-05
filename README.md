# Codex 3P Automation

A Windows-first provider manager for OpenAI Codex Desktop. It supports providers that implement the OpenAI Responses API directly, plus a local compatibility bridge for providers that expose only Chat Completions (including OpenRouter models such as Crouton Alpha).

## What it does

- Configures a custom Codex provider in `%USERPROFILE%\\.codex\\config.toml`.
- Stores the provider API key as a Windows DPAPI-encrypted file under `%LOCALAPPDATA%\\Codex3PAutomation`.
- Uses Codex's supported command-backed provider authentication (`model_providers.<id>.auth.command`) to supply a Bearer token at runtime.
- Tests the selected upstream protocol (Responses or Chat Completions) before changing Codex configuration.
- Starts a loopback-only Responses-to-Chat-Completions bridge when the selected upstream only exposes Chat Completions.
- Translates text, image input parts, function tools, tool-call results, non-streaming output, SSE streaming, and in-memory `previous_response_id` conversation context.
- Creates a byte-for-byte baseline backup and supports guarded restore.
- Launches the installed Codex Desktop app when it can be discovered.

The API key is never written to `config.toml`, source control, command-line arguments, or application logs.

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

The setup wizard defaults to OpenRouter and \`https://openrouter.ai/api/v1\`; it does not hard-code a model ID. Set \`CODEX_MODEL\` in a project \`.env\` file or pass \`--model\` during setup. Choose the upstream protocol with \`CODEX_UPSTREAM_API=responses\` or \`CODEX_UPSTREAM_API=chat-completions\`. An explicit \`--model\` or \`--upstream-api\` value overrides the matching environment setting. If no model is configured, the wizard asks for one.

For \`responses\`, the app tests \`POST /responses\` directly. For \`chat-completions\`, it tests \`POST /chat/completions\` (text, SSE, and function calling), then configures Codex to use a local bridge at \`http://127.0.0.1:8765/v1\`. The bridge translates Codex Responses requests and responses to/from Chat Completions. The API key is still entered via a masked prompt, encrypted with Windows DPAPI, and supplied to the local bridge through Codex's command-backed auth helper. The bridge binds only to loopback and forwards the Authorization token to the upstream provider.

The Chat Completions bridge preserves text, function tool definitions, function calls/results, streaming, and in-memory \`previous_response_id\` context while the bridge process stays running. It currently supports function tools only; built-in Responses tools such as web search are not translated. It degrades Responses forced/required tool selection to Chat Completions \`auto\` because some model routes only support \`auto\`. This is a compatibility layer, not a guarantee that every Responses API feature is available on every Chat Completions model.
## Commands

```powershell
npm start -- setup
npm start -- status
npm start -- test
npm start -- test --tools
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

\`\`\`dotenv
CODEX_MODEL=stealth/crouton-alpha
CODEX_UPSTREAM_API=chat-completions
CODEX_PROXY_PORT=8765
\`\`\`

Then run setup:

\`\`\`powershell
npm start -- setup --name "OpenRouter" --provider-id openrouter --base-url "https://openrouter.ai/api/v1" --reasoning high
\`\`\`

The wizard uses \`CODEX_MODEL\` and \`CODEX_UPSTREAM_API\` as prompt defaults. You can also pass \`--model <id>\` or \`--upstream-api <mode>\` explicitly. \`.env\` is local-only and ignored by Git; do not put API keys in it. The provider API key is always entered through the hidden prompt. The setup probes use the selected model and selected API mode; they do not silently switch to a paid default.

To use a provider that implements Responses directly, set \`CODEX_UPSTREAM_API=responses\`. To use a Chat Completions-only model such as the Crouton Alpha API documented by OpenRouter, set \`CODEX_UPSTREAM_API=chat-completions\`.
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
- Reasoning, image inputs, context limits and web search still depend on the upstream implementation. The Chat Completions bridge supports function tools and text/image input but not built-in Responses tools such as web search. `previous_response_id` context is held in memory and is lost when the bridge process stops.
- If a future Codex release rejects the config, use `restore` and check the current Codex config schema before retrying.

## Security model

The key is encrypted with Windows DPAPI for the current Windows user and decrypted only by a local PowerShell helper when Codex requests a provider token. The credential and helper files live in the user's Local AppData directory. In Chat Completions mode, Codex sends that Bearer token to the bridge over loopback HTTP; the bridge forwards it to the configured upstream provider and never logs it. The bridge binds to `127.0.0.1`, not a LAN/public interface. DPAPI is user-scoped at-rest protection, not protection against malware or another process running as the same user.

The app backs up the original `config.toml` before first application. Restore refuses to overwrite a file that changed since application unless `--force` is supplied. See [SECURITY.md](SECURITY.md).
