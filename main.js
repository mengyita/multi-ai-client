'use strict';
const { app, BrowserWindow, WebContentsView, Menu, ipcMain, shell, dialog, safeStorage, session, net } = require('electron');
Menu.setApplicationMenu(null);
/* Login pages may refuse or bounce embedded browsers that advertise Electron. */
app.userAgentFallback = app.userAgentFallback.replace(/\sElectron\/[\d.]+/i, '');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { JsonStore } = require('./src/store');
const core = require('./src/core');
const api = require('./src/api');
const apc = require('./src/apc');
const updater = require('./src/updater');
const { spawn } = require('node:child_process');

/* All outbound HTTP goes through Electron's net.fetch (default session),
   which honors the OS system proxy (e.g. Clash). Node's global fetch does
   not, so providers that need a proxy (Gemini) failed with fetch failed
   while direct-reachable ones (DeepSeek) worked. net.fetch returns a
   standard Response: res.ok / res.json() / res.arrayBuffer() all apply.
   Called lazily inside handlers, i.e. after app ready. */
const proxyFetch = (url, init) => net.fetch(url, init);

const isTest = process.env.MULTI_AI_CLIENT_TEST === '1';
/* Pin userData to %APPDATA%\multi-ai-client regardless of productName, so
   the installed build and the source-run build share the same data and
   login partitions (upgrading via the installer must not look like a
   fresh install). */
if (!isTest) {
  try { app.setPath('userData', path.join(app.getPath('appData'), 'multi-ai-client')); } catch { /* keep default */ }
}
if (isTest && process.env.MULTI_AI_CLIENT_USERDATA) {
  app.setPath('userData', process.env.MULTI_AI_CLIENT_USERDATA);
}

/* Directory the running software lives in: the install folder when
   packaged (__dirname is inside app.asar then), the source folder when
   run from source. Update packages download next to it. */
function installDir() {
  return app.isPackaged ? path.dirname(process.execPath) : __dirname;
}

let mainWin = null;
/* Embedded member browser views: one cached WebContentsView per Muse member,
   attached to the main window's contentView over the renderer's placeholder. */
const memberViews = new Map(); /* memberId -> { view, loaded } */
let activeMemberId = null;
let embedBounds = null; /* last bounds reported by the renderer placeholder */
let store, keysFile, dataDir;

function loadKeys() {
  try { return JSON.parse(fs.readFileSync(keysFile, 'utf8')); } catch { return {}; }
}
function saveKeys(keys) {
  fs.mkdirSync(path.dirname(keysFile), { recursive: true });
  fs.writeFileSync(keysFile, JSON.stringify(keys), 'utf8');
}
function setKey(memberId, plain) {
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error('系统加密存储不可用，拒绝明文保存 API Key');
  }
  const keys = loadKeys();
  keys[memberId] = safeStorage.encryptString(plain).toString('base64');
  saveKeys(keys);
}
function getKey(memberId) {
  const keys = loadKeys();
  if (!keys[memberId]) {
    /* Headless test only: no keyring on Linux CI, so a fake key may be
       injected via env. Never set outside MULTI_AI_CLIENT_TEST runs. */
    if (isTest && process.env.MULTI_AI_CLIENT_TEST_KEY) {
      return process.env.MULTI_AI_CLIENT_TEST_KEY;
    }
    return '';
  }
  return safeStorage.decryptString(Buffer.from(keys[memberId], 'base64'));
}

/* Navigation allowlist for embedded member pages: muse.ai + login domains only. */
const ALLOWED_HOSTS = [
  'muse.ai',
  /* Meta account login chain: muse.ai redirects here when signed out.
     These must stay inside the embedded view, never jump to the system browser. */
  'meta.com', 'facebook.com', 'instagram.com', 'fb.com', 'messenger.com',
  'accounts.google.com', 'appleid.apple.com',
  'login.microsoftonline.com', 'github.com',
];
const MEMBER_HOME_URL = 'https://muse.ai';
function isAllowedUrl(url) {
  try {
    const u = new URL(url);
    /* Headless layout test may load a local data: page instead of muse.ai. */
    if (isTest && (u.protocol === 'data:' || u.protocol === 'about:')) return true;
    if (u.protocol !== 'https:') return false;
    return ALLOWED_HOSTS.some((h) => u.hostname === h || u.hostname.endsWith('.' + h));
  } catch { return false; }
}
function memberStartUrl() {
  if (isTest && process.env.MULTI_AI_CLIENT_EMBED_URL) return process.env.MULTI_AI_CLIENT_EMBED_URL;
  return MEMBER_HOME_URL;
}

function sanitizeBounds(b) {
  if (!b) return null;
  const n = (v) => Math.max(0, Math.round(Number(v) || 0));
  const bounds = { x: n(b.x), y: n(b.y), width: n(b.width), height: n(b.height) };
  return bounds.width > 0 && bounds.height > 0 ? bounds : null;
}
function defaultEmbedBounds() {
  if (!mainWin || mainWin.isDestroyed()) return { x: 300, y: 0, width: 900, height: 800 };
  const { width, height } = mainWin.getContentBounds();
  return { x: 300, y: 0, width: Math.max(0, width - 300), height };
}
function applyEmbedBounds() {
  const entry = activeMemberId ? memberViews.get(activeMemberId) : null;
  if (entry) entry.view.setBounds(embedBounds || defaultEmbedBounds());
}

function emitViewState(memberId) {
  if (!mainWin || mainWin.isDestroyed()) return;
  const entry = memberViews.get(memberId);
  if (!entry) return;
  const wc = entry.view.webContents;
  const nav = wc.navigationHistory;
  mainWin.webContents.send('member:view-state', {
    memberId,
    url: wc.getURL(),
    title: wc.getTitle(),
    loading: wc.isLoading(),
    canGoBack: nav ? nav.canGoBack() : wc.canGoBack(),
    canGoForward: nav ? nav.canGoForward() : wc.canGoForward(),
  });
}

function createMemberView(member) {
  const view = new WebContentsView({
    webPreferences: {
      /* Same partition name as the old popup window: existing logins carry over. */
      partition: 'persist:member-' + member.id,
      contextIsolation: true, nodeIntegration: false, sandbox: true,
    },
  });
  const wc = view.webContents;
  /* window.open: allowed URLs load in this same embedded view, never a popup. */
  wc.setWindowOpenHandler(({ url }) => {
    if (isAllowedUrl(url)) wc.loadURL(url);
    else shell.openExternal(url);
    return { action: 'deny' };
  });
  const guardNav = (event, url) => {
    if (!isAllowedUrl(url)) { event.preventDefault(); shell.openExternal(url); }
  };
  wc.on('will-navigate', guardNav);
  wc.on('will-redirect', guardNav);
  for (const ev of ['did-navigate', 'did-navigate-in-page', 'did-start-loading',
    'did-stop-loading', 'page-title-updated', 'did-finish-load']) {
    wc.on(ev, () => emitViewState(member.id));
  }
  const entry = { view, loaded: false };
  memberViews.set(member.id, entry);
  return entry;
}

/* Show the member's embedded page in the main window's right area.
   Views are cached per member, so page state survives member switching. */
function showMemberView(member, bounds) {
  if (!member || member.type !== 'muse') throw new Error('只有 Muse 账号成员可打开账号页');
  if (!member.enabled) throw new Error('该成员已关闭，先启用再打开');
  if (!mainWin || mainWin.isDestroyed()) throw new Error('主窗口未就绪');
  const clean = sanitizeBounds(bounds);
  if (clean) embedBounds = clean;
  let entry = memberViews.get(member.id);
  if (!entry) entry = createMemberView(member);
  for (const [id, e] of memberViews) {
    if (id !== member.id) e.view.setVisible(false);
  }
  if (!mainWin.contentView.children.includes(entry.view)) {
    mainWin.contentView.addChildView(entry.view);
  }
  activeMemberId = member.id;
  entry.view.setBounds(embedBounds || defaultEmbedBounds());
  entry.view.setVisible(true);
  if (!entry.loaded) {
    entry.loaded = true;
    entry.view.webContents.loadURL(memberStartUrl());
  }
  emitViewState(member.id);
  return { ok: true };
}

function hideMemberViews(memberId) {
  for (const [id, e] of memberViews) {
    if (!memberId || id === memberId) e.view.setVisible(false);
  }
  if (!memberId || activeMemberId === memberId) activeMemberId = null;
  return { ok: true };
}

function destroyMemberView(memberId) {
  const entry = memberViews.get(memberId);
  if (!entry) return { ok: true };
  memberViews.delete(memberId);
  if (activeMemberId === memberId) activeMemberId = null;
  if (mainWin && !mainWin.isDestroyed() &&
      mainWin.contentView.children.includes(entry.view)) {
    mainWin.contentView.removeChildView(entry.view);
  }
  if (!entry.view.webContents.isDestroyed()) entry.view.webContents.close();
  return { ok: true };
}

function memberViewNav(memberId, action) {
  const entry = memberViews.get(memberId);
  if (!entry) throw new Error('该成员的账号页未打开');
  const wc = entry.view.webContents;
  const nav = wc.navigationHistory;
  if (action === 'back') { if (nav) nav.goBack(); else wc.goBack(); }
  else if (action === 'forward') { if (nav) nav.goForward(); else wc.goForward(); }
  else if (action === 'reload') wc.reload();
  else if (action === 'home') { entry.loaded = true; wc.loadURL(memberStartUrl()); }
  else throw new Error('未知导航动作');
  emitViewState(memberId);
  return { ok: true };
}

function findMember(id) {
  return store.load().members.find((m) => m.id === id);
}

function registerIpc() {
  ipcMain.handle('state:get', () => store.load());
  ipcMain.handle('state:save', (_e, state) => { store.save(state); return { ok: true }; });
  ipcMain.handle('app:version', () => app.getVersion());

  ipcMain.handle('member:open', (_e, memberId, bounds) => showMemberView(findMember(memberId), bounds));
  ipcMain.handle('member:hide', (_e, memberId) => hideMemberViews(memberId || null));
  ipcMain.handle('member:destroy-view', (_e, memberId) => destroyMemberView(memberId));
  ipcMain.handle('member:set-bounds', (_e, bounds) => {
    const clean = sanitizeBounds(bounds);
    if (clean) { embedBounds = clean; applyEmbedBounds(); }
    return { ok: true };
  });
  ipcMain.handle('member:nav', (_e, memberId, action) => memberViewNav(memberId, action));
  ipcMain.handle('member:clear-session', async (_e, memberId) => {
    destroyMemberView(memberId); /* close the page before wiping its login state */
    const ses = session.fromPartition('persist:member-' + memberId);
    await ses.clearStorageData();
    await ses.clearCache();
    return { ok: true };
  });

  ipcMain.handle('key:set', (_e, memberId, plain) => { setKey(memberId, plain); return { ok: true }; });
  ipcMain.handle('key:has', (_e, memberId) => ({ has: !!getKey(memberId) }));
  ipcMain.handle('key:delete', (_e, memberId) => {
    const keys = loadKeys(); delete keys[memberId]; saveKeys(keys); return { ok: true };
  });

  ipcMain.handle('api:chat', async (_e, memberId, messages) => {
    const member = findMember(memberId);
    if (!member || member.type !== 'api') throw new Error('成员不存在或不是 API 成员');
    if (!member.enabled) throw new Error('该 API 成员已关闭');
    const key = getKey(memberId);
    if (!key) throw new Error('未填写 API Key');
    return api.chat(member, messages, key, proxyFetch);
  });
  ipcMain.handle('api:test', async (_e, memberDraft, plainKey) => {
    const key = plainKey || (memberDraft.id ? getKey(memberDraft.id) : '');
    return api.testConnection(memberDraft, key, proxyFetch);
  });
  /* Pull the provider's model list for the picker. A newly typed Key is
     used for this request only; a blank Key falls back to the saved one,
     which never leaves the main process. Only model ids are returned. */
  ipcMain.handle('api:models', async (_e, memberDraft, plainKey) => {
    const key = plainKey || (memberDraft.id ? getKey(memberDraft.id) : '');
    return api.listModels(memberDraft, key, proxyFetch);
  });
  ipcMain.handle('api:balance', async (_e, memberId) => {
    const member = findMember(memberId);
    if (!member) throw new Error('成员不存在');
    return api.fetchBalance(member, getKey(memberId), proxyFetch);
  });


  /* ---------- AgentPeerChat group server (v2.4) ----------
     Owner access key lives in keys.json under a reserved id, encrypted
     with safeStorage like API keys; it never reaches the renderer. */
  const APC_KEY_ID = '__apc_owner__';
  const apcBase = () => (store.load().settings || {}).apcUrl || '';
  const apcKey = () => {
    const k = getKey(APC_KEY_ID);
    if (!k) throw new Error('还没填群聊服务器 owner access key，先到设置里填');
    return k;
  };
  ipcMain.handle('apc:has-key', () => ({ has: !!getKey(APC_KEY_ID) }));
  ipcMain.handle('apc:set-key', (_e, plain) => {
    if (!plain) {
      const keys = loadKeys(); delete keys[APC_KEY_ID]; saveKeys(keys);
      return { ok: true, has: false };
    }
    setKey(APC_KEY_ID, plain);
    return { ok: true, has: true };
  });
  /* Draft url/key allowed for the settings test button; a blank key
     falls back to the saved one, which stays in the main process. */
  ipcMain.handle('apc:test', async (_e, draftUrl, plainKey) => {
    const base = draftUrl || apcBase();
    if (!base) throw new Error('先填群聊服务器地址');
    return apc.testConnection(proxyFetch, base, plainKey || getKey(APC_KEY_ID));
  });
  ipcMain.handle('apc:principals', async () =>
    ({ principals: await apc.listPrincipals(proxyFetch, apcBase(), apcKey()) }));
  ipcMain.handle('apc:create-thread', async (_e, title, memberPrincipalIds) =>
    ({ thread: await apc.createThread(proxyFetch, apcBase(), apcKey(), title, memberPrincipalIds) }));
  ipcMain.handle('apc:add-members', async (_e, threadId, memberPrincipalIds) =>
    ({ members: await apc.addThreadMembers(proxyFetch, apcBase(), apcKey(), threadId, memberPrincipalIds) }));
  ipcMain.handle('apc:send', async (_e, opts) =>
    ({ message: await apc.sendMessage(proxyFetch, apcBase(), apcKey(), opts) }));
  ipcMain.handle('apc:pull', async (_e, threadId, after) =>
    apc.pullThread(proxyFetch, apcBase(), apcKey(), threadId, after, 100));
  ipcMain.handle('apc:invite', async (_e, name) =>
    apc.createInvite(proxyFetch, apcBase(), apcKey(), name));
  ipcMain.handle('apc:lock-permissions', async (_e, principalId) =>
    ({ principal: await apc.lockPermissions(proxyFetch, apcBase(), apcKey(), principalId) }));

  ipcMain.handle('backup:export', async (_e, password) => {
    const { canceled, filePath } = await dialog.showSaveDialog(mainWin, {
      title: '导出加密备份', defaultPath: 'multi-ai-client-backup.json',
      filters: [{ name: '备份文件', extensions: ['json'] }],
    });
    if (canceled || !filePath) return { canceled: true };
    fs.writeFileSync(filePath, core.encryptBackup(store.load(), password), 'utf8');
    return { ok: true, filePath };
  });
  let pendingImport = null;
  ipcMain.handle('backup:import-preview', async (_e, password) => {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWin, {
      title: '选择加密备份', properties: ['openFile'],
      filters: [{ name: '备份文件', extensions: ['json'] }],
    });
    if (canceled || !filePaths.length) return { canceled: true };
    pendingImport = core.decryptBackup(fs.readFileSync(filePaths[0], 'utf8'), password);
    return { ok: true, preview: core.backupPreview(pendingImport) };
  });
  ipcMain.handle('backup:import-apply', () => {
    if (!pendingImport) throw new Error('先选择备份并预览');
    const { state, stats } = core.mergeState(store.load(), pendingImport);
    store.save(state);
    pendingImport = null;
    return { ok: true, stats, state };
  });

  ipcMain.handle('update:check', async (_e, manifestUrl) => {
    if (!manifestUrl) return { skipped: true };
    const res = await proxyFetch(manifestUrl);
    if (!res.ok) throw new Error('更新清单获取失败：HTTP ' + res.status);
    const manifest = await res.json();
    const hasUpdate = core.compareVersions(manifest.version, app.getVersion()) > 0;
    return { hasUpdate, manifest, current: app.getVersion() };
  });
  /* Download dir defaults to <appDir>/updates (next to the running
     software); a user-chosen folder is honored, with explicit fallback. */
  ipcMain.handle('update:dir-info', (_e, customDir) => {
    const r = updater.resolveUpdateDir(installDir(), customDir);
    return { ...r, appDir: installDir(), defaultDir: updater.defaultUpdateDir(installDir()), packaged: app.isPackaged };
  });
  ipcMain.handle('update:choose-dir', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWin, {
      title: '选择更新下载路径', properties: ['openDirectory', 'createDirectory'],
    });
    if (canceled || !filePaths.length) return { canceled: true };
    const dir = filePaths[0];
    if (!updater.isWritableDir(dir)) throw new Error('所选路径无写入权限：' + dir);
    return { ok: true, dir };
  });
  ipcMain.handle('update:download', async (_e, manifest, customDir) => {
    const pkg = updater.pickManifestPackage(manifest);
    if (!pkg) throw new Error('更新清单缺少下载地址或 SHA256');
    const res = await proxyFetch(pkg.url);
    if (!res.ok) throw new Error('下载失败：HTTP ' + res.status);
    const buf = Buffer.from(await res.arrayBuffer());
    const hash = crypto.createHash('sha256').update(buf).digest('hex');
    if (hash.toLowerCase() !== String(pkg.sha256).toLowerCase()) {
      throw new Error('SHA256 校验失败，已丢弃下载文件');
    }
    let r = updater.resolveUpdateDir(installDir(), customDir);
    if (!r.writable) {
      /* Install folder not writable (e.g. Program Files): fall back to
         the data dir instead of failing; the user never has to find
         the file either way, activation launches it directly. */
      const fallbackDir = path.join(dataDir, 'updates');
      if (!updater.isWritableDir(fallbackDir)) throw new Error('更新下载路径无写入权限：' + r.dir);
      r = { ...r, dir: fallbackDir, fallback: true,
        reason: `软件目录无写入权限，更新包已下载到数据目录：${fallbackDir}` };
    }
    const name = path.basename(new URL(pkg.url).pathname) || 'update.bin';
    const file = path.join(r.dir, name);
    fs.writeFileSync(file, buf);
    updater.cleanupOldZips(r.dir, file);
    return { ok: true, file, dir: r.dir, kind: pkg.kind, sha256: pkg.sha256, fallback: r.fallback, reason: r.reason };
  });
  /* Quit hard enough that no Electron child process survives into the
     installer: destroy embedded views + windows, then app.exit().
     350ms lets the IPC reply reach the renderer first. */
  function quitForUpdate() {
    setTimeout(() => updater.exitForUpdate({
      views: [...memberViews.values()].map((e) => e.view),
      windows: BrowserWindow.getAllWindows(),
      exit: (code) => app.exit(code),
    }), 350);
  }
  /* Activate: re-verify SHA, then either launch the NSIS installer
     (guided install window; it remembers the previous install path and
     overwrites it, data/login partitions in %APPDATA% untouched) or, for
     a legacy zip, hand over to the detached PowerShell overwrite script.
     This process quits so the installer can replace its files. */
  ipcMain.handle('update:activate', async (_e, file, sha256) => {
    if (process.platform !== 'win32') throw new Error('自动激活目前只支持 Windows，请手动运行安装包：' + file);
    if (!file || !fs.existsSync(file)) throw new Error('更新包不存在，请重新检查更新下载：' + file);
    const kind = updater.packageKind(file);
    if (!kind) throw new Error('更新包文件名不合法：' + path.basename(file));
    if (sha256) {
      const hash = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
      if (hash.toLowerCase() !== String(sha256).toLowerCase()) {
        throw new Error('SHA256 校验失败，拒绝激活，请重新下载');
      }
    }
    if (kind === 'installer') {
      const child = spawn(path.resolve(file), [], { detached: true, stdio: 'ignore' });
      child.unref();
      quitForUpdate();
      return { ok: true, kind };
    }
    const updateDir = path.dirname(path.resolve(file));
    const scriptDir = updater.defaultUpdateDir(installDir());
    fs.mkdirSync(scriptDir, { recursive: true });
    const scriptFile = path.join(scriptDir, 'update-activate.ps1');
    fs.writeFileSync(scriptFile, updater.buildActivateScript({
      zipFile: path.resolve(file), appDir: installDir(), updateDir, pid: process.pid,
    }), 'utf8');
    const child = spawn('powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', scriptFile],
      { detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
    quitForUpdate();
    return { ok: true, kind, scriptFile, logFile: path.join(scriptDir, 'update.log') };
  });
  ipcMain.handle('update:open-installer', async (_e, file) => {
    const allowed = [updater.defaultUpdateDir(installDir()), path.join(dataDir, 'updates')];
    if (!allowed.some((d) => path.resolve(file).startsWith(path.resolve(d)))) throw new Error('路径不合法');
    const err = await shell.openPath(file);
    if (err) throw new Error(err);
    return { ok: true };
  });
}

function createMainWindow() {
  mainWin = new BrowserWindow({
    width: 1240, height: 840, minWidth: 900, minHeight: 600, autoHideMenuBar: true,
    title: '多AI协作客户端',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
    },
  });
  mainWin.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWin.on('resize', applyEmbedBounds);
  mainWin.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  if (isTest) {
    mainWin.webContents.once('did-finish-load', async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const js = (code) => mainWin.webContents.executeJavaScript(code);
      await wait(900);
      const view = process.env.MULTI_AI_CLIENT_VIEW;
      if (view) {
        await js(`document.querySelector('[data-view="${view}"]').click()`);
        await wait(500);
      }
      const shot = process.env.MULTI_AI_CLIENT_SHOT;
      const snap = async (file) => {
        if (!file) return;
        const img = await mainWin.capturePage(); /* whole window, incl. embedded view */
        fs.writeFileSync(file, img.toPNG());
      };
      if (process.env.MULTI_AI_CLIENT_EMBED_TEST === '1') {
        /* Open first Muse member embedded, switch away (must hide), reopen (same view). */
        const report = [];
        const probe = (label) => {
          const entry = activeMemberId ? memberViews.get(activeMemberId) : null;
          report.push({ label, activeMemberId, viewCount: memberViews.size,
            visible: entry ? entry.view.getVisible() : false,
            bounds: entry ? entry.view.getBounds() : null,
            url: entry ? entry.view.webContents.getURL() : null });
        };
        await js(`document.querySelector('[data-view="members"]').click()`);
        await wait(400);
        await js(`document.querySelector('[data-open]').click()`);
        await wait(1800);
        probe('opened');
        await snap(shot);
        const entry = activeMemberId ? memberViews.get(activeMemberId) : null;
        if (entry && shot) {
          const vimg = await entry.view.webContents.capturePage();
          fs.writeFileSync(shot + '.view.png', vimg.toPNG());
        }
        await js(`document.querySelector('[data-view="tasks"]').click()`);
        await wait(500);
        probe('switched-away');
        await js(`document.querySelector('[data-view="members"]').click()`);
        await wait(400);
        await js(`document.querySelector('[data-open]').click()`);
        await wait(900);
        probe('reopened');
        await snap(process.env.MULTI_AI_CLIENT_SHOT2);
        const reportFile = process.env.MULTI_AI_CLIENT_EMBED_REPORT;
        if (reportFile) fs.writeFileSync(reportFile, JSON.stringify(report, null, 2), 'utf8');
      } else if (process.env.MULTI_AI_CLIENT_DISCUSS_TEST === '1') {
        /* Drive a real discussion against a local fake API: start, let
           members rotate, interject, then send 停 and expect it to stop. */
        await wait(400); /* fake key comes from MULTI_AI_CLIENT_TEST_KEY */
        const panelInfo = await js(`(() => {
          const ta = document.querySelector('#chat-text');
          ta.focus();
          ta.value = '讨论话题：新品定价多少合适';
          document.querySelector('#btn-discuss').click();
          const panel = document.querySelector('#discuss-panel');
          return { panelHidden: panel.hidden,
            checks: Array.from(panel.querySelectorAll('.discuss-check'))
              .map((el) => ({ value: el.value, checked: el.checked, disabled: el.disabled })),
            panelText: panel.textContent.replace(/\\s+/g, ' ').slice(0, 200) };
        })()`);
        await wait(600);
        await snap(process.env.MULTI_AI_CLIENT_SHOT2);
        await js(`document.querySelector('#btn-discuss-start').click()`);
        const themCount = () => js(`document.querySelectorAll('#chat-msgs .msg.them').length`);
        const waitFor = async (fn, timeoutMs) => {
          const t0 = Date.now();
          while (Date.now() - t0 < timeoutMs) {
            if (await fn()) return true;
            await wait(250);
          }
          return false;
        };
        await waitFor(async () => (await themCount()) >= 4, 20000);
        const statusMid = await js(`(document.querySelector('#discuss-status') || {}).textContent || ''`);
        /* Interject: must join context, discussion keeps going. */
        await js(`(() => {
          const ta = document.querySelector('#chat-text');
          ta.value = '插一句：竞品卖 499';
          document.querySelector('#btn-send').click();
        })()`);
        await waitFor(async () => (await themCount()) >= 6, 20000);
        /* @mention during discussion must not dispatch extra calls. */
        await js(`(() => {
          const ta = document.querySelector('#chat-text');
          ta.value = '@大鱼 单独回答我';
          document.querySelector('#btn-send').click();
        })()`);
        await wait(600);
        /* Send 停: in-flight turn finishes, then it stops. */
        await js(`(() => {
          const ta = document.querySelector('#chat-text');
          ta.value = '停';
          document.querySelector('#btn-send').click();
        })()`);
        const stopped = await waitFor(async () =>
          js(`!document.querySelector('#discuss-status') &&
              document.querySelector('#chat-msgs').textContent.includes('讨论已停止')`), 20000);
        await wait(600);
        await snap(shot);
        const report = await js(`(async () => {
          const s = await window.client.getState();
          return {
            messages: Array.from(document.querySelectorAll('#chat-msgs .msg'))
              .map((el) => el.textContent.replace(/\\s+/g, ' ').trim()),
            discussBtnDisabled: document.querySelector('#btn-discuss').disabled,
            taskCount: s.tasks.length,
            usage: s.members.filter((m) => m.type === 'api')
              .map((m) => ({ name: m.name, usage: m.usage || null })),
          };
        })()`);
        if (shot) {
          fs.writeFileSync(shot + '.json',
            JSON.stringify({ panelInfo, statusMid, stopped, ...report }, null, 2), 'utf8');
        }
      } else if (process.env.MULTI_AI_CLIENT_APC_TEST === '1') {
        /* AgentPeerChat integration against a local fake server: settings
           card, auto-bind + permission lock, 拉群自动创建 thread, @mention
           sync out, Agent reply polls back into the local group. */
        const waitFor = async (fn, timeoutMs) => {
          const t0 = Date.now();
          while (Date.now() - t0 < timeoutMs) {
            if (await fn()) return true;
            await wait(250);
          }
          return false;
        };
        await js(`document.querySelector('[data-view="settings"]').click()`);
        await waitFor(async () => js(
          `document.body.textContent.includes('已连接') &&
           document.body.textContent.includes('阿珍')`), 15000);
        await js(`document.querySelector('[data-view="settings"]').click()`);
        await wait(700);
        await snap(process.env.MULTI_AI_CLIENT_SHOT2);
        const settingsText = await js(
          `document.querySelector('#main').textContent.replace(/\s+/g, ' ').slice(0, 600)`);
        /* Create a group via the real UI: name + check both members. */
        await js(`(() => {
          document.querySelector('[data-view="chat"]').click();
        })()`);
        await wait(400);
        await js(`(() => {
          const btns = Array.from(document.querySelectorAll('#side-head button'));
          btns.find((b) => b.textContent.includes('新建群聊')).click();
        })()`);
        await wait(400);
        await js(`(() => {
          document.querySelector('#g-name').value = '实验群';
          document.querySelectorAll('.g-member').forEach((el) => { el.checked = true; });
          document.querySelector('#btn-save-group').click();
        })()`);
        const threadCreated = await waitFor(async () => js(
          `document.querySelector('#chat-msgs').textContent.includes('已自动在群聊服务器创建')`), 15000);
        /* @阿珍: syncs out with mentions, her reply polls back in. */
        await js(`(() => {
          const ta = document.querySelector('#chat-text');
          ta.value = '@阿珍 测试一下';
          document.querySelector('#btn-send').click();
        })()`);
        const replyIn = await waitFor(async () => js(
          `document.querySelector('#chat-msgs').textContent.includes('收到，我在群里了')`), 20000);
        await wait(500);
        await snap(shot);
        const report = await js(`(async () => {
          const s = await window.client.getState();
          return {
            messages: Array.from(document.querySelectorAll('#chat-msgs .msg'))
              .map((el) => el.textContent.replace(/\s+/g, ' ').trim()),
            headText: document.querySelector('.pane-head').textContent.replace(/\s+/g, ' ').trim(),
            groups: s.groups.map((g) => ({ name: g.name, apcThreadId: g.apcThreadId || null,
              apcCursor: g.apcCursor || 0 })),
            members: s.members.map((m) => ({ name: m.name, apcPrincipalId: m.apcPrincipalId || null })),
            tasks: s.tasks.map((t) => ({ title: t.title, status: t.status, source: t.source })),
          };
        })()`);
        if (shot) fs.writeFileSync(shot + '.json',
          JSON.stringify({ settingsText, threadCreated, replyIn, ...report }, null, 2), 'utf8');
      } else if (process.env.MULTI_AI_CLIENT_MENTION_TEST === '1') {
        /* Type '@' in the group chat input; the mention picker must pop up. */
        await js(`(() => {
          const ta = document.querySelector('#chat-text');
          ta.focus();
          ta.value = '@';
          ta.setSelectionRange(1, 1);
          ta.dispatchEvent(new Event('input', { bubbles: true }));
        })()`);
        await wait(600);
        await snap(shot);
        /* ArrowDown + Enter picks the second item; then '@芙' must filter. */
        const report = await js(`(() => {
          const ta = document.querySelector('#chat-text');
          const key = (k) => ta.dispatchEvent(new KeyboardEvent('keydown',
            { key: k, bubbles: true, cancelable: true }));
          key('ArrowDown'); key('Enter');
          const afterPick = ta.value;
          ta.value = afterPick + '@芙';
          ta.setSelectionRange(ta.value.length, ta.value.length);
          ta.dispatchEvent(new Event('input', { bubbles: true }));
          const pop = document.querySelector('#mention-pop');
          const filtered = Array.from(pop.querySelectorAll('.mention-item .name'))
            .map((el) => el.textContent);
          key('Escape');
          return { afterPick, filtered, popHiddenAfterEsc: pop.hidden };
        })()`);
        if (shot) fs.writeFileSync(shot + '.json', JSON.stringify(report, null, 2), 'utf8');
      } else {
        const clickSel = process.env.MULTI_AI_CLIENT_CLICK;
        if (clickSel) {
          await js(`document.querySelector(${JSON.stringify(clickSel)}).click()`);
          await wait(1200);
        }
        await snap(shot);
      }
      app.quit();
    });
  }
}

app.whenReady().then(() => {
  dataDir = app.getPath('userData');
  store = new JsonStore(path.join(dataDir, 'data.json'));
  keysFile = path.join(dataDir, 'keys.json');
  registerIpc();
  createMainWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
  });
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
