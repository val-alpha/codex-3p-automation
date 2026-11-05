# Security

## Credential handling

- Never pass API keys using command-line flags, URLs, source files, or Codex TOML values.
- The interactive setup prompt masks typed characters.
- Windows DPAPI encrypts the key for the current Windows user.
- The generated token helper prints only the decrypted Bearer token to stdout when Codex invokes it.
- Application logs and status output never include the token.
- Do not commit files from `%LOCALAPPDATA%\\Codex3PAutomation`.

## Threat model and limitations

DPAPI protects the key at rest from other Windows users and casual file disclosure. It does not protect against malware, administrator access, or another process running as the same user. A local process able to invoke the helper as the same user can request the token, because Codex itself must be able to use it.

The helper script is generated locally and contains only a path to the DPAPI ciphertext, not the plaintext key. Review local helper files before trusting modified copies of this project.

## Reporting

Do not open public issues containing API keys, authorization headers, request bodies with secrets, or private Codex logs. Rotate any key that may have been disclosed.
