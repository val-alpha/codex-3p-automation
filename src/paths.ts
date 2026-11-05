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

function assertSafeProfileId(profileId: string): void {
  if (!/^codex-3p-[a-z0-9-]{1,55}$/.test(profileId)) {
    throw new Error("Invalid managed provider ID in local state.");
  }
}

export function getCredentialPath(profileId: string): string {
  assertSafeProfileId(profileId);
  return path.join(getCredentialsDir(), `${profileId}.dpapi`);
}

export function getTokenHelperPath(profileId: string): string {
  assertSafeProfileId(profileId);
  return path.join(getAppHome(), "helpers", `${profileId}-token.ps1`);
}

export function getProxyPidPath(): string {
  return path.join(getAppHome(), "compatibility-proxy.pid");
}
