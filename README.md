# Codex 3P Automation

A Windows-first local provider manager for OpenAI Codex Desktop.

The project configures Codex custom model providers through the supported `~/.codex/config.toml` interface, starting with OpenRouter's OpenAI Responses API. API credentials are stored locally using Windows DPAPI and exposed to Codex through a command-backed bearer-token helper; they are never written into Codex config or source control.

Implementation is developed on feature branches. See the implementation branch for the runnable MVP and setup instructions.
