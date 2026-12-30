'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const updater = require('../src/updater');

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'updater-test-')); }

test('default download dir is <appDir>/updates', () => {
  const app = tmp();
  const r = updater.resolveUpdateDir(app, '');
  assert.equal(r.dir, path.join(app, 'updates'));
  assert.equal(r.isDefault, true);
  assert.equal(r.fallback, false);
  assert.equal(r.writable, true);
});

test('custom dir is honored and persisted value round-trips', () => {
  const app = tmp(); const custom = path.join(tmp(), 'my downloads');
  const r = updater.resolveUpdateDir(app, custom);
  assert.equal(r.dir, custom);
  assert.equal(r.isDefault, false);
  assert.equal(r.fallback, false);
});

test('unwritable custom dir falls back to default with reason', () => {
  const app = tmp();
  const fileAsDir = path.join(tmp(), 'a-file');
  fs.writeFileSync(fileAsDir, 'x');
  const r = updater.resolveUpdateDir(app, path.join(fileAsDir, 'sub'));
  assert.equal(r.fallback, true);
  assert.equal(r.dir, path.join(app, 'updates'));
  assert.match(r.reason, /回退/);
});

test('cleanup keeps newest own zip, never touches other files', () => {
  const dir = tmp();
  const old = path.join(dir, 'multi-ai-client-v2.4.1.zip');
  const keep = path.join(dir, 'multi-ai-client-v2.4.3.zip');
  const other = path.join(dir, 'important.zip');
  for (const f of [old, keep, other]) fs.writeFileSync(f, 'x');
  const removed = updater.cleanupOldZips(dir, keep);
  assert.deepEqual(removed, ['multi-ai-client-v2.4.1.zip']);
  assert.equal(fs.existsSync(keep), true);
  assert.equal(fs.existsSync(other), true);
});

test('depsChanged detects dependency changes only', () => {
  const a = { version: '1.7.2', devDependencies: { electron: '^35.0.0' } };
  const b = { version: '1.7.3', devDependencies: { electron: '^35.0.0' } };
  const c = { version: '1.7.3', devDependencies: { electron: '^36.0.0' } };
  assert.equal(updater.depsChanged(a, b), false);
  assert.equal(updater.depsChanged(a, c), true);
});

test('activate script waits for exit, skips node_modules/updates, logs, relaunches', () => {
  const s = updater.buildActivateScript({
    zipFile: "D:\\多ai管理平台\\multi-ai-client\\updates\\multi-ai-client-v2.4.3.zip",
    appDir: "D:\\多ai管理平台\\multi-ai-client",
    updateDir: "D:\\多ai管理平台\\multi-ai-client\\updates",
    pid: 1234,
  });
  assert.match(s, /Get-Process -Id \$AppPid/);
  assert.match(s, /Expand-Archive/);
  assert.match(s, /"node_modules", "updates"/);
  assert.match(s, /update\.log/);
  assert.match(s, /start-client\.cmd/);
  assert.match(s, /electron\.exe/);
  assert.match(s, /setup-\[\\d\.\]\+\\\.exe/);
  assert.match(s, /zip kept/);
});

test('zip name pattern only matches our packages', () => {
  assert.equal(updater.ZIP_NAME_RE.test('multi-ai-client-v2.4.3.zip'), true);
  assert.equal(updater.ZIP_NAME_RE.test('evil.zip'), false);
  assert.equal(updater.ZIP_NAME_RE.test('multi-ai-client-v2.4.3.exe'), false);
});

test('packageKind distinguishes installer exe and legacy zip', () => {
  assert.equal(updater.packageKind('multi-ai-client-setup-1.7.4.exe'), 'installer');
  assert.equal(updater.packageKind('D:\\apps\\updates\\multi-ai-client-setup-1.7.4.exe'), 'installer');
  assert.equal(updater.packageKind('multi-ai-client-v2.4.4.zip'), 'zip');
  assert.equal(updater.packageKind('evil.exe'), null);
  assert.equal(updater.packageKind('multi-ai-client-v2.4.4.exe'), null);
});

test('pickManifestPackage: new manifest prefers installer, old manifest zip still works', () => {
  const base = 'https://example.com/releases/';
  const fresh = updater.pickManifestPackage({
    version: '1.7.4',
    url: base + 'multi-ai-client-setup-1.7.4.exe', sha256: 'aaa',
    installerUrl: base + 'multi-ai-client-setup-1.7.4.exe', installerSha256: 'aaa',
    zipUrl: base + 'multi-ai-client-v2.4.4.zip', zipSha256: 'bbb',
  });
  assert.deepEqual(fresh, { kind: 'installer', url: base + 'multi-ai-client-setup-1.7.4.exe', sha256: 'aaa' });
  /* url-only installer manifest (no explicit fields) */
  assert.equal(updater.pickManifestPackage({ url: base + 'multi-ai-client-setup-1.7.4.exe', sha256: 'aaa' }).kind, 'installer');
  /* legacy zip-only manifest */
  assert.deepEqual(
    updater.pickManifestPackage({ url: base + 'multi-ai-client-v2.4.3.zip', sha256: 'ccc' }),
    { kind: 'zip', url: base + 'multi-ai-client-v2.4.3.zip', sha256: 'ccc' });
  assert.equal(updater.pickManifestPackage({ version: '1.7.4' }), null);
  assert.equal(updater.pickManifestPackage(null), null);
});

test('cleanup removes old installer exes too, keeps newest package only', () => {
  const dir = tmp();
  const oldExe = path.join(dir, 'multi-ai-client-setup-1.7.3.exe');
  const oldZip = path.join(dir, 'multi-ai-client-v2.4.3.zip');
  const keep = path.join(dir, 'multi-ai-client-setup-1.7.4.exe');
  const other = path.join(dir, 'keep-me.exe');
  for (const f of [oldExe, oldZip, keep, other]) fs.writeFileSync(f, 'x');
  const removed = updater.cleanupOldZips(dir, keep).sort();
  assert.deepEqual(removed, ['multi-ai-client-setup-1.7.3.exe', 'multi-ai-client-v2.4.3.zip']);
  assert.equal(fs.existsSync(keep), true);
  assert.equal(fs.existsSync(other), true);
});

test('exitForUpdate destroys views/windows then hard-exits', () => {
  const calls = [];
  const view = { webContents: { isDestroyed: () => false, close: () => calls.push('view-close') }, destroy: () => calls.push('view-destroy') };
  const win = { isDestroyed: () => false, destroy: () => calls.push('win-destroy') };
  const dead = { isDestroyed: () => true, destroy: () => calls.push('dead-destroy') };
  updater.exitForUpdate({ views: [view], windows: [win, dead], exit: (c) => calls.push('exit-' + c) });
  assert.deepEqual(calls, ['view-close', 'view-destroy', 'win-destroy', 'exit-0']);
});

test('exitForUpdate survives throwing destroyers and still exits', () => {
  const calls = [];
  const bad = { webContents: { isDestroyed: () => false, close: () => { throw new Error('x'); } } };
  updater.exitForUpdate({ views: [bad], windows: [], exit: (c) => calls.push(c) });
  assert.deepEqual(calls, [0]);
});
