'use strict';
/* Update download/activation logic (pure + fs, no Electron imports).
   Downloads default to <appDir>/updates so the package lands next to the
   running software instead of a hidden AppData folder (which caused a
   new copy in one place and the old copy still being launched). */
const fs = require('node:fs');
const path = require('node:path');

const ZIP_NAME_RE = /^multi-ai-client-v[\d.]+\.zip$/i;
const INSTALLER_NAME_RE = /^multi-ai-client-setup-[\d.]+\.exe$/i;
const PACKAGE_NAME_RE = /^multi-ai-client-(?:v[\d.]+\.zip|setup-[\d.]+\.exe)$/i;

/* 'installer' (NSIS setup exe, guided install window) | 'zip' (legacy
   source package, PowerShell overwrite) | null (not our package). */
function packageKind(file) {
  const name = String(file || '').split(/[\\/]/).pop();
  if (INSTALLER_NAME_RE.test(name)) return 'installer';
  if (ZIP_NAME_RE.test(name)) return 'zip';
  return null;
}

/* Manifest package selection, backward compatible both ways:
   - new manifest: url/sha256 point at the installer exe, zipUrl/zipSha256
     keep the legacy zip as backup; installerUrl/installerSha256 spell the
     installer out explicitly.
   - old manifest: url/sha256 point at the zip -> zip flow.
   - old clients reading a new manifest only see url/sha256/notes and
     ignore the extra fields (they download the exe; activation there
     rejects the filename, so notes tell them to run the installer). */
function pickManifestPackage(manifest) {
  if (!manifest) return null;
  if (manifest.installerUrl && manifest.installerSha256) {
    return { kind: 'installer', url: manifest.installerUrl, sha256: manifest.installerSha256 };
  }
  if (manifest.url && manifest.sha256) {
    const name = (() => { try { return path.basename(new URL(manifest.url).pathname); } catch { return ''; } })();
    return { kind: packageKind(name) || 'zip', url: manifest.url, sha256: manifest.sha256 };
  }
  if (manifest.zipUrl && manifest.zipSha256) {
    return { kind: 'zip', url: manifest.zipUrl, sha256: manifest.zipSha256 };
  }
  return null;
}

function defaultUpdateDir(appDir) {
  return path.join(appDir, 'updates');
}

function isWritableDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, '.write-probe');
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
    return true;
  } catch { return false; }
}

/* custom empty -> default. custom set but missing/unwritable -> default
   with fallback=true and a human-readable reason (never silently). */
function resolveUpdateDir(appDir, custom) {
  const def = defaultUpdateDir(appDir);
  const wanted = String(custom || '').trim();
  if (!wanted) {
    return { dir: def, isDefault: true, fallback: false, reason: '', writable: isWritableDir(def) };
  }
  if (isWritableDir(wanted)) {
    return { dir: wanted, isDefault: false, fallback: false, reason: '', writable: true };
  }
  return {
    dir: def, isDefault: true, fallback: true, writable: isWritableDir(def),
    reason: `自定义下载路径不可用（不存在或无写入权限）：${wanted}，已回退到软件目录 updates 文件夹。`,
  };
}

/* Delete only our own downloaded packages (installer exe / legacy zip),
   keep the newest one (keepFile). Never touches anything else in a
   user-chosen folder. */
function cleanupOldZips(dir, keepFile) {
  const removed = [];
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return removed; }
  const keep = keepFile ? path.resolve(keepFile) : '';
  const zips = names
    .filter((n) => PACKAGE_NAME_RE.test(n))
    .map((n) => ({ name: n, full: path.join(dir, n), mtime: safeMtime(path.join(dir, n)) }))
    .sort((a, b) => b.mtime - a.mtime);
  for (const z of zips) {
    if (path.resolve(z.full) === keep) continue;
    if (!keep && z === zips[0]) continue; /* keep most recent */
    try { fs.unlinkSync(z.full); removed.push(z.name); } catch { /* locked: leave it */ }
  }
  return removed;
}
function safeMtime(p) { try { return fs.statSync(p).mtimeMs; } catch { return 0; } }

function depsChanged(oldPkg, newPkg) {
  const pick = (p) => JSON.stringify({
    dependencies: (p && p.dependencies) || {},
    devDependencies: (p && p.devDependencies) || {},
  });
  return pick(oldPkg) !== pick(newPkg);
}

function psQuote(s) { return "'" + String(s).replace(/'/g, "''") + "'"; }

/* PowerShell activation script. Runs detached after the app quits:
   wait for the app process to exit (Windows file locks), expand the zip
   to staging, copy over the app dir excluding node_modules/ and updates/,
   clean old zips (keep the one just used), relaunch. Any failure is
   logged and the old version is relaunched; the zip is kept for manual
   overwrite. */
function buildActivateScript({ zipFile, appDir, updateDir, pid }) {
  const logFile = path.join(defaultUpdateDir(appDir), 'update.log');
  return [
    "$ErrorActionPreference = 'Stop'",
    `$Zip = ${psQuote(zipFile)}`,
    `$AppDir = ${psQuote(appDir)}`,
    `$UpdateDir = ${psQuote(updateDir)}`,
    `$LogFile = ${psQuote(logFile)}`,
    `$AppPid = ${Number(pid) || 0}`,
    'function Log($m) { $line = (Get-Date -Format "yyyy-MM-dd HH:mm:ss") + " " + $m; Add-Content -Path $LogFile -Value $line -Encoding UTF8 }',
    'function Relaunch($why) {',
    '  $exe = Join-Path $AppDir "node_modules\\electron\\dist\\electron.exe"',
    '  if (($why -eq "deps") -or (-not (Test-Path $exe))) {',
    '    Log "relaunch via start-client.cmd ($why)"',
    '    Start-Process -FilePath "cmd.exe" -ArgumentList "/c", (Join-Path $AppDir "start-client.cmd") -WorkingDirectory $AppDir',
    '  } else {',
    '    Log "relaunch electron.exe ($why)"',
    '    Start-Process -FilePath $exe -ArgumentList "." -WorkingDirectory $AppDir',
    '  }',
    '}',
    'try {',
    '  New-Item -ItemType Directory -Force -Path (Split-Path $LogFile) | Out-Null',
    '  Log "activate start zip=$Zip appDir=$AppDir"',
    '  if ($AppPid -gt 0) {',
    '    $deadline = (Get-Date).AddSeconds(90)',
    '    while ((Get-Process -Id $AppPid -ErrorAction SilentlyContinue) -and ((Get-Date) -lt $deadline)) { Start-Sleep -Milliseconds 500 }',
    '    if (Get-Process -Id $AppPid -ErrorAction SilentlyContinue) { throw "app process $AppPid still running after 90s, aborting to avoid locked files" }',
    '  }',
    '  Start-Sleep -Seconds 1',
    '  $staging = Join-Path $UpdateDir ("staging-" + (Get-Date -Format "yyyyMMddHHmmss"))',
    '  New-Item -ItemType Directory -Force -Path $staging | Out-Null',
    '  Expand-Archive -Path $Zip -DestinationPath $staging -Force',
    '  $src = $staging',
    '  if (-not (Test-Path (Join-Path $src "package.json"))) {',
    '    $inner = Get-ChildItem $staging -Directory | Where-Object { Test-Path (Join-Path $_.FullName "package.json") } | Select-Object -First 1',
    '    if ($inner) { $src = $inner.FullName } else { throw "package.json not found in update zip" }',
    '  }',
    '  $depsChanged = $false',
    '  try {',
    '    $oldPkg = Get-Content (Join-Path $AppDir "package.json") -Raw | ConvertFrom-Json',
    '    $newPkg = Get-Content (Join-Path $src "package.json") -Raw | ConvertFrom-Json',
    '    $oldDeps = (@{ dependencies = $oldPkg.dependencies; devDependencies = $oldPkg.devDependencies } | ConvertTo-Json -Compress -Depth 5)',
    '    $newDeps = (@{ dependencies = $newPkg.dependencies; devDependencies = $newPkg.devDependencies } | ConvertTo-Json -Compress -Depth 5)',
    '    $depsChanged = ($oldDeps -ne $newDeps)',
    '    Log ("versions old=" + $oldPkg.version + " new=" + $newPkg.version + " depsChanged=" + $depsChanged)',
    '  } catch { Log ("deps check skipped: " + $_.Exception.Message) }',
    '  $copied = $false',
    '  for ($try = 1; $try -le 5 -and -not $copied; $try++) {',
    '    try {',
    '      Get-ChildItem $src -Force | Where-Object { $_.Name -notin @("node_modules", "updates") } | ForEach-Object {',
    '        Copy-Item $_.FullName -Destination $AppDir -Recurse -Force',
    '      }',
    '      $copied = $true',
    '    } catch { Log ("copy attempt $try failed: " + $_.Exception.Message); Start-Sleep -Seconds 2 }',
    '  }',
    '  if (-not $copied) { throw "copy failed after 5 attempts; zip kept for manual overwrite: $Zip" }',
    '  Log "copy done (node_modules and updates preserved)"',
    '  Get-ChildItem $UpdateDir -File -ErrorAction SilentlyContinue |',
    '    Where-Object { $_.Name -match "^multi-ai-client-(v[\\d.]+\\.zip|setup-[\\d.]+\\.exe)$" -and $_.FullName -ne $Zip } |',
    '    ForEach-Object { try { Remove-Item $_.FullName -Force; Log ("removed old zip " + $_.Name) } catch {} }',
    '  try { Remove-Item $staging -Recurse -Force } catch {}',
    '  if ($depsChanged) { Relaunch "deps" } else { Relaunch "ok" }',
    '  Log "activate done"',
    '} catch {',
    '  try { Log ("activate FAILED: " + $_.Exception.Message + " ; zip kept at $Zip for manual overwrite") } catch {}',
    '  try { Relaunch "fallback" } catch {}',
    '}',
    '',
  ].join('\r\n');
}

/* Hard-exit for update activation. app.quit() alone left Electron child
   processes (embedded member views / GPU / renderer) alive long enough
   for the NSIS installer to pop "app cannot be closed, close it
   manually" -- even after the window was gone. Destroy every view and
   window first, then app.exit() so no process tree survives. Deps are
   injected so this is unit-testable without Electron. */
function exitForUpdate({ views = [], windows = [], exit }) {
  for (const v of views) {
    try { if (v && v.webContents && !v.webContents.isDestroyed()) v.webContents.close(); } catch {}
    try { if (v && typeof v.destroy === 'function') v.destroy(); } catch {}
  }
  for (const w of windows) {
    try { if (w && !w.isDestroyed()) w.destroy(); } catch {}
  }
  exit(0);
}

module.exports = {
  ZIP_NAME_RE, INSTALLER_NAME_RE, PACKAGE_NAME_RE, packageKind,
  pickManifestPackage, defaultUpdateDir, isWritableDir, resolveUpdateDir,
  cleanupOldZips, depsChanged, buildActivateScript, exitForUpdate,
};
