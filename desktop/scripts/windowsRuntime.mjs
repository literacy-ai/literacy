import { execFileSync } from "node:child_process";
import { constants, copyFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Only the build machine needs a licensed Visual Studio C++ installation.
// Use the redistributable CRT folder, never DLLs from the system directory.
export function stageWindowsRuntime(bin, redist = process.env.VCToolsRedistDir) {
  const x64 = redist && join(redist, "x64");
  const folder = x64 && existsSync(x64) && readdirSync(x64).find(name => /^Microsoft\.VC14\d\.CRT$/i.test(name));
  if (!folder) throw new Error("Build from a Visual Studio C++ developer prompt with VCToolsRedistDir set and the x64 CRT installed.");
  const source = join(x64, folder);
  // The three x64 CRT imports used by the pinned PostgreSQL binaries.
  const entries = readdirSync(source);
  const files = ["vcruntime140.dll", "msvcp140.dll", "vcruntime140_1.dll"].map(dll => {
    const file = entries.find(name => name.toLowerCase() === dll);
    if (!file) throw new Error(`Missing ${dll} in ${source}`);
    return file;
  });
  for (const name of files) {
    const pe = readFileSync(join(source, name));
    const offset = pe.length >= 64 ? pe.readUInt32LE(60) : 0;
    if (!offset || offset + 6 > pe.length || pe.readUInt32LE(offset) !== 0x4550 || pe.readUInt16LE(offset + 4) !== 0x8664) {
      throw new Error(`Expected an x64 redistributable DLL: ${name}`);
    }
  }
  const powershell = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  // Node can inherit PowerShell 7's incompatible module path on Windows runners.
  // Load the signature verifier from Windows PowerShell's own installation.
  execFileSync(powershell, ["-NoProfile", "-NonInteractive", "-Command", String.raw`
    $ErrorActionPreference = 'Stop'
    $env:PSModulePath = $PSHOME + '\Modules'
    Import-Module ($PSHOME + '\Modules\Microsoft.PowerShell.Security\Microsoft.PowerShell.Security.psd1')
    foreach ($file in ($env:LITERACY_CRT_FILES -split ';')) {
      $sig = Get-AuthenticodeSignature -LiteralPath $file
      if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -notmatch '(^|, *)O=Microsoft Corporation(,|$)') {
        throw ('Invalid Microsoft signature on ' + $file + ' (' + $sig.Status + ', ' + $sig.SignerCertificate.Subject + ')')
      }
    }
  `], { cwd: source, windowsHide: true, timeout: 60000, env: { ...process.env, LITERACY_CRT_FILES: files.join(";") } });
  for (const name of files) copyFileSync(join(source, name), join(bin, name), constants.COPYFILE_EXCL);
}
