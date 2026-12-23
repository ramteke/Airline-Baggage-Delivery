import { spawn } from "node:child_process";
import { unlink } from "node:fs/promises";
import { resolve } from "node:path";

export type ChatGPTCredential = {
  client_id: string;
  subject: string;
  email?: string;
  issuer: string;
  id_token: string;
  access_token?: string;
  refresh_token?: string;
  token_type: string;
  expires_at: number;
  scopes: string[];
  saved_at: string;
};

const credentialPath = resolve(".data/chatgpt-credentials.dpapi");
const psQuote = (value: string) => `'${value.replaceAll("'", "''")}'`;

function powershell(script: string, input?: string): Promise<string> {
  return new Promise((resolveOutput, reject) => {
    if (process.platform !== "win32") return reject(new Error("Protected ChatGPT storage currently requires Windows DPAPI."));
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    const child = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    // Windows PowerShell emits a benign CLIXML progress preamble on stderr even on success.
    // Drain it, but never surface it: it could contain implementation details and is not an error signal.
    child.stderr.on("data", () => undefined);
    child.on("error", () => reject(new Error("Windows DPAPI could not be started.")));
    child.on("close", code => code === 0 ? resolveOutput(stdout) : reject(new Error("Windows DPAPI credential operation failed.")));
    child.stdin.end(input ?? "");
  });
}

export async function readCredential(): Promise<ChatGPTCredential | null> {
  if (process.platform !== "win32") return null;
  const script = `$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; $p=${psQuote(credentialPath)}; if (-not (Test-Path -LiteralPath $p)) { exit 0 }; $cipher=[IO.File]::ReadAllBytes($p); $plain=[System.Security.Cryptography.ProtectedData]::Unprotect($cipher,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser); [Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); [Console]::Write([System.Text.Encoding]::UTF8.GetString($plain))`;
  const result = await powershell(script);
  return result.trim() ? JSON.parse(result) as ChatGPTCredential : null;
}

export async function saveCredential(credential: ChatGPTCredential): Promise<void> {
  if (process.platform !== "win32") throw new Error("Protected ChatGPT storage currently requires Windows DPAPI.");
  const temporary = `${credentialPath}.tmp`;
  const script = `$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; $p=${psQuote(credentialPath)}; $tmp=${psQuote(temporary)}; $raw=[Console]::In.ReadToEnd(); $bytes=[System.Text.Encoding]::UTF8.GetBytes($raw); $cipher=[System.Security.Cryptography.ProtectedData]::Protect($bytes,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser); [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($p)) | Out-Null; [IO.File]::WriteAllBytes($tmp,$cipher); Move-Item -LiteralPath $tmp -Destination $p -Force`;
  await powershell(script, JSON.stringify(credential));
}

export async function clearCredential(): Promise<void> {
  try { await unlink(credentialPath); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("Could not clear protected ChatGPT credentials."); }
}
