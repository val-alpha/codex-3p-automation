# Codex 3P Automation

A Windows-first local provider manager for OpenAI Codex Desktop. The first supported provider preset is OpenRouter using its OpenAI Responses API endpoint.

## What it does

- Configures a custom Codex provider in `%USERPROFILE%\\.codex\\config.toml`.
- Stores the provider API key as a Windows DPAPI-encrypted file under `%LOCALAPPDATA%\\Codex3PAutomation`.
- Uses Codex's supported command-backed provider authentication (`model_providers.<id>.auth.command`) to supply a Bearer token at runtime.
- Tests the Responses API before changing Codex configuration.
- Creates a byte-for-byte baseline backup and supports guarded restore.
- Launches the installed Codex Desktop app when it can be discovered.

The API key is never written to `config.toml`, source control, command-line arguments, or application logs.

## Requirements

- Windows 10/11
- Node.js 22.12 or newer
- Codex Desktop installed
- An API key for a provider that implements the OpenAI Responses API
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

The setup wizard defaults to OpenRouter, `https://openrouter.ai/api/v1`, and `openai/gpt-6-sol`. The key is requested via a masked prompt. Before changing Codex config, the wizard requires three successful probes through `POST /responses`: non-streaming inference, SSE streaming through `response.completed`, and a forced function call. It offers to launch Codex Desktop only after all three pass.

## Commands

```powershell
npm start -- setup
npm start -- status
npm start -- test
npm start -- test --tools
npm start -- launch
npm start -- restore
npm start -- restore --force
```

Use `npm run dev -- <command>` while developing.

### Custom Responses-compatible provider

```powershell
npm start -- setup --name "My Gateway" --provider-id my-gateway --base-url https://gateway.example/v1 --model vendor/model-id
```

API keys are only accepted through the masked prompt, not command-line flags.

## Codex Desktop limitations

- This uses Codex's custom provider configuration, not binary patching or a fake ChatGPT login.
- Codex Desktop must be restarted to read changed config. The launcher does not silently terminate an existing process.
- Some Desktop builds show a generic `Custom` label instead of the upstream model name. The configured model is still the default for new conversations; the picker is controlled by Codex and is not patched here.
- Existing threads may retain their original provider. Start a new conversation after applying a provider.
- Reasoning, image inputs, context limits and web search still depend on the upstream implementation. Setup requires a basic function-calling probe, and `test --tools` can repeat that probe later; this does not guarantee every Codex-specific tool works.
- If a future Codex release rejects the config, use `restore` and check the current Codex config schema before retrying.

## Security model

The key is encrypted with Windows DPAPI for the current Windows user and decrypted only by a local PowerShell helper when Codex requests a provider token. The credential and helper files live in the user's Local AppData directory. DPAPI is user-scoped at-rest protection, not protection against malware or another process running as the same user.

The app backs up the original `config.toml` before first application. Restore refuses to overwrite a file that changed since application unless `--force` is supplied. See [SECURITY.md](SECURITY.md).
