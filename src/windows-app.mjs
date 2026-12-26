import fs from 'node:fs';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { PROJECT_ROOT } from './paths.mjs';

const run = promisify(execFile);
const psOptions = ['-NoProfile', '-NonInteractive'];
const query = String.raw`
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$running = @(Get-Process -Name ChatGPT,Codex -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path -notlike '*\resources\codex.exe' } | Select-Object -ExpandProperty Path -Unique)
$packages = @(Get-AppxPackage -Name OpenAI.Codex -ErrorAction SilentlyContinue | Sort-Object Version -Descending | ForEach-Object {
  $pkg = $_
  $manifest = Get-AppxPackageManifest -Package $pkg.PackageFullName -ErrorAction SilentlyContinue
  foreach ($app in $manifest.Package.Applications.Application) {
    if ($app.Executable -notmatch '^(app[\\/])?(ChatGPT|Codex)\.exe$' -or $app.VisualElements.AppListEntry -eq 'none') { continue }
    $aliases = @($app.Extensions.Extension | Where-Object Category -eq 'windows.appExecutionAlias' | ForEach-Object { $_.AppExecutionAlias.ExecutionAlias.Alias })
    [pscustomobject]@{ root=$pkg.InstallLocation; family=$pkg.PackageFamilyName; id=$app.Id; executable=$app.Executable; aliases=$aliases }
  }
})
ConvertTo-Json -InputObject @{running=$running;packages=$packages} -Depth 4 -Compress
`;

const queryArgs = [...psOptions, '-Command', query];
const queryOptions = { encoding: 'utf8', windowsHide: true, timeout: 10000 };

export function windowsInstallations() {
  if (process.platform === 'win32') {
    try {
      return JSON.parse(execFileSync('powershell.exe', queryArgs, queryOptions));
    } catch { /* Explicit paths and standalone installs can still be inspected. */ }
  }
  return { running: [], packages: [] };
}

// Keep the HTTP server responsive while checking for a new package on reconnect.
export async function refreshInstallations(signal) {
  if (process.platform !== 'win32') return { running: [], packages: [] };
  try {
    const { stdout } = await run('powershell.exe', queryArgs, { ...queryOptions, signal });
    return JSON.parse(stdout);
  } catch (cause) { throw new Error('无法读取 Windows 应用信息，请检查系统提示后重新检测。', { cause }); }
}

const win = path.win32;
const sameFile = (a, b) => win.normalize(a).toLowerCase() === win.normalize(b).toLowerCase();

// The package's real executable identifies a running process. Launching it by
// absolute path, however, loses the Windows identity required by the updater.
export function windowsLaunchTarget(executable, packages, localAppData = process.env.LOCALAPPDATA, readLink = fs.readlinkSync) {
  const pkg = packages.find(p => sameFile(win.join(p.root, p.executable), executable));
  if (!pkg) {
    if (/(?:^|[\\/])WindowsApps[\\/]/i.test(executable)) return { kind: 'unregistered' };
    return { kind: 'executable' };
  }
  const appId = pkg.family + '!' + pkg.id;
  if (localAppData) {
    for (const name of pkg.aliases) {
      if (!name || win.basename(name) !== name || !/\.exe$/i.test(name)) continue;
      // A Windows execution alias is a reparse point. stat/existsSync can give
      // EACCES even when it works. Never resolve a global alias via PATH.
      const alias = win.join(localAppData, 'Microsoft', 'WindowsApps', pkg.family, name);
      try {
        if (sameFile(readLink(alias), executable)) return { kind: 'package-alias', appId, alias };
      } catch { /* Disabled or absent alias. Use registered activation instead. */ }
    }
  }
  return { kind: 'package-id', appId };
}

export async function activatePackage(appId, args) {
  const script = path.join(PROJECT_ROOT, 'scripts', 'activate-package.ps1');
  const { stdout } = await run('powershell.exe', [...psOptions, '-ExecutionPolicy', 'Bypass', '-File', script, appId],
    { encoding: 'utf8', windowsHide: true, timeout: 15000, env: { ...process.env, C2W_LAUNCH_ARGS: args.join(' ') } });
  const pid = Number(stdout.trim());
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Invalid process ID from Windows activation');
  return pid;
}
