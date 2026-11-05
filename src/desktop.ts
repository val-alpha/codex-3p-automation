import { spawn } from "node:child_process";
import { access } from "node:fs/promises";
import path from "node:path";
import os from "node:os";

function encodePowerShell(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64");
}

function runPowerShell(script: string): Promise<string> {
  if (process.platform !== "win32") {
    throw new Error("Codex Desktop auto-launch is currently supported on Windows only.");
  }
  return new Promise((resolve, reject) => {
    const child = spawn(
      "powershell.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encodePowerShell(script)],
      { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }
    );
    if (!child.stdout || !child.stderr) {
      child.kill();
      reject(new Error("PowerShell process did not expose the expected output streams."));
      return;
    }

    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });
    child.on("error", () => reject(new Error("Could not start Windows PowerShell.")));
    child.on("close", (code) => {
      if (code === 0) resolve(stdout.trim());
      else reject(new Error(stderr.trim() || "PowerShell exited with code " + String(code) + "."));
    });
  });
}

async function existingExecutable(): Promise<string | null> {
  const candidates = [
    process.env.CODEX_DESKTOP_PATH,
    path.join(os.homedir(), "AppData", "Local", "Programs", "Codex", "Codex.exe"),
    path.join(os.homedir(), "AppData", "Local", "Programs", "OpenAI", "Codex", "Codex.exe"),
    path.join(process.env.ProgramFiles || "C:\\Program Files", "Codex", "Codex.exe")
  ].filter((candidate): candidate is string => Boolean(candidate?.trim()));

  for (const candidate of candidates) {
    try {
      await access(candidate);
      return candidate;
    } catch {
      // Continue looking.
    }
  }
  return null;
}

export async function launchCodexDesktop(): Promise<{ launched: boolean; message: string }> {
  if (process.platform !== "win32") {
    return { launched: false, message: "Automatic Desktop launch is Windows-only in this release." };
  }

  const running = await runPowerShell(
    "$p = Get-Process -Name 'Codex','CodexDesktop' -ErrorAction SilentlyContinue; if ($p) { 'running' }"
  ).catch(() => "");
  if (running === "running") {
    return {
      launched: false,
      message: "Codex Desktop is already running. Close it completely, then run npm start -- launch so it reloads config.toml. The launcher will not terminate it without consent."
    };
  }

  const executable = await existingExecutable();
  if (executable) {
    const child = spawn(executable, [], { detached: true, stdio: "ignore", windowsHide: false });
    child.unref();
    return { launched: true, message: "Launched Codex Desktop: " + executable };
  }

  const appId = await runPowerShell(
    "$app = Get-StartApps | Where-Object { $_.Name -match 'Codex' -or $_.AppID -match 'Codex' } | Select-Object -First 1; if ($app) { $app.AppID }"
  ).catch(() => "");

  if (appId) {
    const escapedAppId = appId.replace(/'/g, "''");
    await runPowerShell("Start-Process -FilePath 'explorer.exe' -ArgumentList 'shell:AppsFolder\\" + escapedAppId + "'");
    return { launched: true, message: "Launched the Codex app registered in Windows Start Apps." };
  }

  return {
    launched: false,
    message: "Could not locate Codex Desktop. Set CODEX_DESKTOP_PATH to the full path of Codex.exe, then run npm start -- launch."
  };
}
