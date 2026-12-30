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
  assert.match(s, /multi-ai-client-v\[\\d\.\]\+\\\.zip/);
  assert.match(s, /zip kept/);
});

test('zip name pattern only matches our packages', () => {
  assert.equal(updater.ZIP_NAME_RE.test('multi-ai-client-v2.4.3.zip'), true);
  assert.equal(updater.ZIP_NAME_RE.test('evil.zip'), false);
  assert.equal(updater.ZIP_NAME_RE.test('multi-ai-client-v2.4.3.exe'), false);
});
