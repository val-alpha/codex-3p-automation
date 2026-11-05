# Security

## Credential handling

- Never pass API keys using command-line flags, URLs, source files, or Codex TOML values.
- The interactive setup prompt masks typed characters.
- Windows DPAPI encrypts the key for the current Windows user.
- The generated token helper prints only the decrypted Bearer token to stdout when Codex invokes it.
- Application logs and status output never include the token.
- Do not commit files from `%LOCALAPPDATA%\\Codex3PAutomation`.

## Local compatibility bridge

In Chat Completions mode, Codex's command-backed auth helper supplies the configured upstream API key as a Bearer token to the local bridge. The bridge binds only to `127.0.0.1`, does not write authorization headers or request bodies to logs, and forwards the token to the configured HTTPS upstream. Do not change the bind address to `0.0.0.0` or expose the bridge through a reverse proxy or tunnel. The loopback bridge is intended for local use by the same Windows user and is not a multi-user service.

The bridge keeps `previous_response_id` conversation context in process memory for up to four hours and a bounded number of turns. Restarting or stopping the bridge clears that context; start a new Codex conversation after a bridge restart.

## Threat model and limitations

DPAPI protects the key at rest from other Windows users and casual file disclosure. It does not protect against malware, administrator access, or another process running as the same user. A local process able to invoke the helper as the same user can request the token, because Codex itself must be able to use it.

The helper script is generated locally and contains only a path to the DPAPI ciphertext, not the plaintext key. Review local helper files before trusting modified copies of this project.

## Reporting

Do not open public issues containing API keys, authorization headers, request bodies with secrets, or private Codex logs. Rotate any key that may have been disclosed.
