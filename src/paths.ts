import os from "node:os";
import path from "node:path";

export function getCodexHome(): string {
  return path.resolve(process.env.CODEX_HOME?.trim() || path.join(os.homedir(), ".codex"));
}

export function getCodexConfigPath(): string {
  return path.join(getCodexHome(), "config.toml");
}

export function getAppHome(): string {
  const localAppData =
    process.env.LOCALAPPDATA?.trim() ||
    path.join(os.homedir(), "AppData", "Local");
  return path.join(localAppData, "Codex3PAutomation");
}

export function getCredentialsDir(): string {
  return path.join(getAppHome(), "credentials");
}

export function getBackupsDir(): string {
  return path.join(getAppHome(), "backups");
}

export function getStatePath(): string {
  return path.join(getAppHome(), "state.json");
}

export function getProfilePath(): string {
  return path.join(getAppHome(), "active-profile.json");
}

export function getCredentialPath(profileId: string): string {
  return path.join(getCredentialsDir(), `${profileId}.dpapi`);
}

export function getTokenHelperPath(profileId: string): string {
  return path.join(getAppHome(), "helpers", `${profileId}-token.ps1`);
}
