import { execFile, spawnSync } from 'node:child_process';
import { gzipSync } from 'node:zlib';
import { NETWORK_FILTERS } from './windows-network.js';
import path from 'node:path';
import { promisify } from 'node:util';

// Only invoked by a local settings change or the explicit setup command.
// Never run a file from the project, or pass user input to the UAC process.
const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
const powershell = path.join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const key = 'HKCU\\Software\\iceCoder\\SandboxV1';
let installed: { ready: boolean; expires: number } | undefined;
let setup: Promise<boolean> | undefined;

export function hasWindowsSandboxAccount(refresh = false) {
  if (process.platform !== 'win32') return false;
  if (!refresh && installed && installed.expires > Date.now()) return installed.ready;
  // Both markers must exist. Do not capture the credential blob. Another
  // instance may complete setup or uninstall while this window stays open.
  const present = (value:string) => spawnSync(path.join(system, 'reg.exe'), ['query', key, '/v', value], {
    cwd: system, stdio: 'ignore', windowsHide: true, timeout: 3000,
  }).status === 0;
  const ready = present('WorkspaceGroup') && present('Identity');
  installed = { ready, expires: Date.now() + 30_000 };
  return ready;
}

// The password never appears in a command line, file or log. Only the original
// interactive user's DPAPI context can decrypt the credential.
const preamble = String.raw`
$ErrorActionPreference = 'Stop'
$env:PSModulePath = "$PSHOME\Modules"
$owner = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
if ($owner -ne '__OWNER__') { exit 10 }
$key = 'HKCU:\Software\iceCoder\SandboxV1'
`;
const network = String.raw`
Add-Type -TypeDefinition @'
${NETWORK_FILTERS}
'@
`;
const provision = preamble + network + String.raw`
function Add-WorkspaceGroup($name, $sid) {
  $group = New-LocalGroup -Name ($name + '_g') -Description 'iceCoder sandbox workspace access'
  try {
    Add-LocalGroupMember -SID $group.SID -Member (Get-LocalUser -SID $sid)
    $null = New-ItemProperty -LiteralPath $key -Name WorkspaceGroup -PropertyType String -Value $group.SID.Value -Force
  } catch {
    Remove-LocalGroup -SID $group.SID
    throw
  }
}
$record = Get-ItemProperty -LiteralPath $key -ErrorAction SilentlyContinue
$installed = $record.Identity
if (!$installed -and $record.WorkspaceGroup) { exit 12 }
if ($installed) {
  $parts = $installed.Split('|')
  $known = Get-LocalUser -SID $parts[1]
  if ($known.Name -notmatch '^icebox_[0-9a-f]{12}$' -or $known.Description -ne 'iceCoder offline sandbox' -or $known.Name -ne $parts[0]) { exit 12 }
  if (!$record.WorkspaceGroup) {
    Add-WorkspaceGroup $known.Name $known.SID
  }
  exit 0
}
$account = 'icebox_' + [Guid]::NewGuid().ToString('N').Substring(0,12)
$bytes = New-Object byte[] 36
[Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
$secret = ConvertTo-SecureString ('Az9!' + [Convert]::ToBase64String($bytes)) -AsPlainText -Force
$created = $null
try {
  $created = New-LocalUser -Name $account -Password $secret -AccountNeverExpires -PasswordNeverExpires -UserMayNotChangePassword -Disabled -Description 'iceCoder offline sandbox'
  $sid = $created.SID.Value
  [IceNetwork]::Apply($sid,$true)
  $filtered = $true
  $null = New-Item -Path $key -Force
  $value = $account + '|' + $sid + '|' + (ConvertFrom-SecureString $secret)
  $null = New-ItemProperty -LiteralPath $key -Name Identity -PropertyType String -Value $value -Force
  Enable-LocalUser -SID $sid
  Add-WorkspaceGroup $account $sid
} catch {
  if ($created) {
    Remove-LocalUser -SID $created.SID -ErrorAction SilentlyContinue
    Remove-ItemProperty -LiteralPath $key -Name Identity -ErrorAction SilentlyContinue
    if ($filtered) { [IceNetwork]::Apply($sid,$false) }
  }
  exit 11
}
`;

// This path is available only to the explicit maintenance command. Do not
// delete anything based solely on the contents of a writable HKCU key.
const verifyRemoval = preamble + String.raw`
$record = Get-ItemProperty -LiteralPath $key
$parts = $record.Identity.Split('|')
if ($parts.Length -ne 3 -or $parts[0] -notmatch '^icebox_[0-9a-f]{12}$' -or !$record.WorkspaceGroup) { exit 12 }
$user = Get-LocalUser -SID $parts[1]
$group = Get-LocalGroup -SID $record.WorkspaceGroup
if ($user.Name -ne $parts[0] -or $user.Description -ne 'iceCoder offline sandbox') { exit 12 }
if ($group.Name -ne ($user.Name + '_g') -or $group.Description -ne 'iceCoder sandbox workspace access') { exit 12 }
$members = @(Get-LocalGroupMember -SID $group.SID)
if ($members.Count -ne 1 -or $members[0].SID.Value -ne $user.SID.Value) { exit 12 }
`;
const remove = verifyRemoval + network + String.raw`
function Assert-Stopped {
  $account = $env:COMPUTERNAME + '\' + $user.Name
  if (Get-Process -IncludeUserName | Where-Object { $_.UserName -eq $account }) { throw 'Sandbox in use' }
}
Assert-Stopped
Disable-LocalUser -SID $user.SID
try {
  Assert-Stopped
  [IceNetwork]::Apply($user.SID.Value,$false)
} catch {
  if ($user.Enabled) { Enable-LocalUser -SID $user.SID }
  throw
}
Remove-LocalGroup -SID $group.SID
Remove-LocalUser -SID $user.SID
Remove-ItemProperty -LiteralPath $key -Name Identity,WorkspaceGroup
`;

function encoded(command: string) {
  return Buffer.from(command, 'utf16le').toString('base64');
}

async function perform(operation: 'install' | 'check' | 'remove') {
  const invoke = promisify(execFile);
  const options = { cwd: system, windowsHide: true, timeout: 120000 };
  const flags = ['-NoProfile', '-NonInteractive', '-EncodedCommand'];
  const result = await invoke(powershell, [...flags, encoded('[Security.Principal.WindowsIdentity]::GetCurrent().User.Value')], options);
  const owner = result.stdout.trim();
  if (!/^S-1-[0-9-]+$/.test(owner)) return false;
  if (operation === 'check') {
    await invoke(powershell, [...flags, encoded(verifyRemoval.replace('__OWNER__',owner))], options);
    return true;
  }
  const source = operation === 'install' ? provision : remove;
  const compressed = gzipSync(Buffer.from(source.replace('__OWNER__', owner))).toString('base64');
  const script = encoded("$ErrorActionPreference='Stop'; $s=[IO.MemoryStream]::new([Convert]::FromBase64String('" + compressed +
    "')); $g=[IO.Compression.GZipStream]::new($s,[IO.Compression.CompressionMode]::Decompress); & ([scriptblock]::Create([IO.StreamReader]::new($g).ReadToEnd()))");
  const launch = "$ErrorActionPreference='Stop'; $p = Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -WindowStyle Hidden -Verb RunAs -Wait -PassThru -ArgumentList '-NoProfile -NonInteractive -EncodedCommand " + script + "'; exit $p.ExitCode";
  try { await invoke(powershell, [...flags, encoded(launch)], options); }
  finally { installed = undefined; }
  return hasWindowsSandboxAccount() === (operation === 'install');
}

export function setupWindowsSandbox() {
  if (setup) return setup;
  if (hasWindowsSandboxAccount(true)) return Promise.resolve(true);
  if (process.platform !== 'win32') return Promise.resolve(false);
  return setup = perform('install').finally(() => { setup = undefined; });
}

export async function removeWindowsSandbox(confirm: boolean) {
  if (!hasWindowsSandboxAccount(true)) return false;
  return perform(confirm ? 'remove' : 'check');
}
