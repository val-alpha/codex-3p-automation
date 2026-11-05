import { spawn } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { getAppHome, getCredentialPath, getCredentialsDir, getTokenHelperPath } from "./paths.js";

function assertWindows(): void {
  if (process.platform !== "win32") {
    throw new Error("Credential storage currently requires Windows DPAPI (Windows 10/11).");
  }
}

function encodePowerShell(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64");
}

function runPowerShell(script: string, stdin?: string): Promise<string> {
  assertWindows();

  return new Promise((resolve, reject) => {
    const child = spawn(
      "powershell.exe",
      [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-EncodedCommand",
        encodePowerShell(script)
      ],
      { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] }
    );

    if (!child.stdin || !child.stdout || !child.stderr) {
      child.kill();
      reject(new Error("PowerShell process did not expose the expected input/output streams."));
      return;
    }

    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", () => reject(new Error("Could not start Windows PowerShell.")));
    child.on("close", (code) => {
      if (code === 0) {
        resolve(stdout.trim());
      } else {
        // Do not include stdin or command contents in errors: stdin may contain an API key.
        reject(new Error("Windows credential helper failed. Check PowerShell availability and current-user DPAPI permissions (exit code " + String(code) + ")."));
      }
    });

    child.stdin.end(stdin ?? "");
  });
}

export async function protectLocalSecret(secret: Buffer): Promise<Buffer> {
  if (process.platform !== "win32") return secret;
  const script = `
$ErrorActionPreference = 'Stop'
$plain = [Console]::In.ReadToEnd()
if ([string]::IsNullOrWhiteSpace($plain)) { throw 'Empty secret input.' }
$secure = ConvertTo-SecureString -String $plain -AsPlainText -Force
$cipher = ConvertFrom-SecureString -SecureString $secure
[Console]::Out.Write($cipher)
`;
  return Buffer.from(await runPowerShell(script, secret.toString("base64")), "utf8");
}

export async function unprotectLocalSecret(encrypted: Buffer): Promise<Buffer> {
  if (process.platform !== "win32") return encrypted;
  const script = `
$ErrorActionPreference = 'Stop'
$cipher = [Console]::In.ReadToEnd().Trim()
if ([string]::IsNullOrWhiteSpace($cipher)) { throw 'Empty encrypted secret.' }
$secure = ConvertTo-SecureString -String $cipher
$ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try {
  $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)
  [Console]::Out.Write($plain)
}
finally {
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)
}
`;
  const base64 = await runPowerShell(script, encrypted.toString("utf8"));
  return Buffer.from(base64, "base64");
}

export async function storeApiKey(profileId: string, apiKey: string): Promise<void> {
  assertWindows();
  if (!apiKey.trim()) {
    throw new Error("API key cannot be empty.");
  }

  const credentialPath = getCredentialPath(profileId);
  await mkdir(path.dirname(credentialPath), { recursive: true });

  const script = `
$ErrorActionPreference = 'Stop'
$plain = [Console]::In.ReadToEnd()
if ([string]::IsNullOrWhiteSpace($plain)) { throw 'Empty credential input.' }
$secure = ConvertTo-SecureString -String $plain -AsPlainText -Force
$cipher = ConvertFrom-SecureString -SecureString $secure
[Console]::Out.Write($cipher)
`;
  const encrypted = await runPowerShell(script, apiKey);
  if (!encrypted) {
    throw new Error("Windows DPAPI did not return an encrypted credential.");
  }
  await writeFile(credentialPath, encrypted, { encoding: "utf8", mode: 0o600 });
}

export async function readApiKey(profileId: string): Promise<string> {
  assertWindows();
  const credentialPath = getCredentialPath(profileId);
  const encrypted = (await readFile(credentialPath, "utf8")).trim();
  if (!encrypted) {
    throw new Error("The saved credential is empty. Run setup again.");
  }

  const escapedPath = credentialPath.replace(/'/g, "''");
  const script = `
$ErrorActionPreference = 'Stop'
$cipher = [System.IO.File]::ReadAllText('${escapedPath}').Trim()
$secure = ConvertTo-SecureString -String $cipher
$ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try {
  $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)
  [Console]::Out.Write($plain)
}
finally {
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)
}
`;
  return runPowerShell(script);
}

export async function writeTokenHelper(profileId: string): Promise<string> {
  assertWindows();
  const credentialPath = getCredentialPath(profileId);
  const helperPath = getTokenHelperPath(profileId);
  await mkdir(path.dirname(helperPath), { recursive: true });

  const escapedPath = credentialPath.replace(/'/g, "''");
  const helper = `# Generated by Codex 3P Automation. Contains no plaintext API key.
$ErrorActionPreference = 'Stop'
try {
  $cipher = [System.IO.File]::ReadAllText('${escapedPath}').Trim()
  if ([string]::IsNullOrWhiteSpace($cipher)) { throw 'Credential is missing.' }
  $secure = ConvertTo-SecureString -String $cipher
  $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
  try {
    $token = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)
    [Console]::Out.Write($token)
  }
  finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)
  }
}
catch {
  [Console]::Error.WriteLine('Codex 3P token helper failed: ' + $_.Exception.Message)
  exit 1
}
`;

  await writeFile(helperPath, helper, { encoding: "utf8", mode: 0o600 });
  return helperPath;
}

export async function credentialExists(profileId: string): Promise<boolean> {
  try {
    await readFile(getCredentialPath(profileId));
    return true;
  } catch {
    return false;
  }
}

export async function removeCredential(profileId: string): Promise<void> {
  await Promise.all([
    rm(getCredentialPath(profileId), { force: true }),
    rm(getTokenHelperPath(profileId), { force: true })
  ]);
}

export async function ensureAppDirectories(): Promise<void> {
  await Promise.all([
    mkdir(getCredentialsDir(), { recursive: true }),
    mkdir(path.join(getAppHome(), "helpers"), { recursive: true })
  ]);
}

export interface CredentialSnapshot {
  encryptedCredential: Buffer | null;
  tokenHelper: Buffer | null;
}

async function readOptionalFile(filePath: string): Promise<Buffer | null> {
  try {
    return await readFile(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export async function snapshotCredentialFiles(profileId: string): Promise<CredentialSnapshot> {
  return {
    encryptedCredential: await readOptionalFile(getCredentialPath(profileId)),
    tokenHelper: await readOptionalFile(getTokenHelperPath(profileId))
  };
}

export async function restoreCredentialFiles(
  profileId: string,
  snapshot: CredentialSnapshot
): Promise<void> {
  const credentialPath = getCredentialPath(profileId);
  const helperPath = getTokenHelperPath(profileId);
  await mkdir(path.dirname(credentialPath), { recursive: true });
  await mkdir(path.dirname(helperPath), { recursive: true });

  if (snapshot.encryptedCredential) {
    await writeFile(credentialPath, snapshot.encryptedCredential, { mode: 0o600 });
  } else {
    await rm(credentialPath, { force: true });
  }

  if (snapshot.tokenHelper) {
    await writeFile(helperPath, snapshot.tokenHelper, { mode: 0o600 });
  } else {
    await rm(helperPath, { force: true });
  }
}
