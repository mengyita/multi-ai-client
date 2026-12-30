'use strict';
const { PROVIDERS, TASK_STATUSES, quotaStatus, parseMentions, shouldAutoEnableApiMember,
  buildDiscussionMessages, runDiscussion, boundPrincipalId, matchAgentBindings,
  apcMentionIds, apcThreadMemberIds, apcPendingMembers, groupDispatchRoute } = window.Shared;
const bridge = window.client || null;

let state = null;
let view = 'chat';
let activeConv = null; /* {kind:'group'|'dm', id} */
let taskFilter = { memberId: '', status: '' };
let saveTimer = null;
let embedMemberId = null; /* Muse member whose page is embedded on the right */
let embedSuspended = false; /* native view hidden while a modal is open */
const apiKeyKnown = new Map(); /* memberId -> bool, runtime only, never persisted */
let discussion = null; /* running discussion (no round limit), runtime only:
  { conv, convKey, participantIds, completed, currentName, stopRequested,
    mentionHintShown } */
let discussPanelOpen = false;
/* AgentPeerChat group server runtime state (never persisted except
   settings.apcUrl, member bindings and group thread ids/cursors). */
const apc = { connected: false, me: null, principals: [], hasKey: false,
  error: '', failures: 0, timer: null, pulling: false };

const $ = (s, el) => (el || document).querySelector(s);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = (p) => p + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
const memberById = (id) => state.members.find((m) => m.id === id);
/* Electron wraps IPC failures as "Error invoking remote method 'api:chat':
   Error: <real message>" — show only the real (Chinese) reason. */
function cleanErrorMessage(e) {
  let raw = e;
  if (raw && typeof raw === 'object') {
    /* Nested server error {error:{code,message}} or an Error whose
       message is itself an object: flatten, never "[object Object]". */
    const inner = raw.error && typeof raw.error === 'object' ? raw.error : null;
    if (inner) raw = [inner.code, inner.message].filter(Boolean).join(' · ');
    else if (typeof raw.message === 'string') raw = raw.message;
    else if (raw.message && typeof raw.message === 'object') {
      const m = raw.message;
      raw = [m.code, m.message].filter(Boolean).join(' · ') || '未知错误';
    } else {
      try { raw = JSON.stringify(raw); } catch { raw = '未知错误'; }
    }
  }
  return String(raw || '未知错误')
    .replace(/^Error invoking remote method\s+['"][^'"]+['"]:\s*/i, '')
    .replace(/^Error:\s*/i, '')
    .replace(/\[object Object\]/g, '服务器返回了无法显示的错误');
}
const groupById = (id) => state.groups.find((g) => g.id === id);

function toast(text) {
  const t = $('#toast'); t.textContent = text; t.style.display = 'block';
  clearTimeout(t._h); t._h = setTimeout(() => { t.style.display = 'none'; }, 3200);
}
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    try {
      if (bridge) await bridge.saveState(state);
      else localStorage.setItem('multi-ai-client-state', JSON.stringify(state));
    } catch (e) { toast('保存失败：' + cleanErrorMessage(e)); }
  }, 250);
}

/* ---------- theme (appearance) ---------- */
const THEME_COLOR_DEFS = [
  { id: 'mono', name: '黑白', swatch: 'linear-gradient(135deg,#111 50%,#f5f5f7 50%)',
    accent: { light: '#1c1c1e', dark: '#f2f2f7' }, text: { light: '#ffffff', dark: '#1c1c1e' }, check: '#8e8e93' },
  { id: 'blue', name: '蓝', swatch: '#0a5cff', accent: '#0a5cff', text: '#ffffff', check: '#ffffff' },
  { id: 'sky', name: '亮蓝', swatch: '#32ade6', accent: '#32ade6', text: '#ffffff', check: '#ffffff' },
  { id: 'violet', name: '紫', swatch: '#5e5ce6', accent: '#5e5ce6', text: '#ffffff', check: '#ffffff' },
  { id: 'pink', name: '粉', swatch: '#ff2d92', accent: '#ff2d92', text: '#ffffff', check: '#ffffff' },
  { id: 'orange', name: '橙', swatch: '#ff9500', accent: '#ff9500', text: '#ffffff', check: '#ffffff' },
  { id: 'green', name: '绿', swatch: '#34c759', accent: '#34c759', text: '#ffffff', check: '#ffffff' },
  { id: 'brown', name: '棕', swatch: '#a2845e', accent: '#a2845e', text: '#ffffff', check: '#ffffff' },
  { id: 'white', name: '白', swatch: '#ffffff', accent: '#ffffff', text: '#1c1c1e', check: '#1c1c1e' },
];
const systemDarkMq = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
function ensureThemeSettings() {
  if (!state.settings) state.settings = {};
  if (!['light', 'dark', 'system'].includes(state.settings.themeMode)) state.settings.themeMode = 'light';
  if (!THEME_COLOR_DEFS.some((c) => c.id === state.settings.themeColor)) state.settings.themeColor = 'violet';
}
function resolvedTheme() {
  const mode = state && state.settings ? state.settings.themeMode : 'light';
  if (mode === 'dark') return 'dark';
  if (mode === 'system') return systemDarkMq && systemDarkMq.matches ? 'dark' : 'light';
  return 'light';
}
function applyTheme() {
  if (!state) return;
  ensureThemeSettings();
  const theme = resolvedTheme();
  const def = THEME_COLOR_DEFS.find((c) => c.id === state.settings.themeColor) || THEME_COLOR_DEFS[3];
  const pick = (v) => (typeof v === 'object' ? v[theme] : v);
  const root = document.documentElement;
  root.dataset.theme = theme;
  root.dataset.accent = def.id;
  root.style.setProperty('--accent', pick(def.accent));
  root.style.setProperty('--accent-text', pick(def.text));
}
if (systemDarkMq) {
  const onSystemTheme = () => { if (state && state.settings && state.settings.themeMode === 'system') applyTheme(); };
  if (systemDarkMq.addEventListener) systemDarkMq.addEventListener('change', onSystemTheme);
  else if (systemDarkMq.addListener) systemDarkMq.addListener(onSystemTheme);
}

async function load() {
  if (bridge) state = await bridge.getState();
  else {
    try { state = JSON.parse(localStorage.getItem('multi-ai-client-state')); } catch { state = null; }
    if (!state) state = { members: [], groups: [{ id: 'group-work', name: '工作群', memberIds: [] }],
      messages: [], tasks: [], unread: {}, settings: { updateUrl: 'https://raw.githubusercontent.com/mengyita/multi-ai-client/main/update.json', updateUrlUserSet: false, updateCheckOnStart: true, updateDir: '', pendingUpdate: null, themeMode: 'light', themeColor: 'violet' } };
  }
  if (!activeConv && state.groups.length) activeConv = { kind: 'group', id: state.groups[0].id };
  if (!state.settings) state.settings = {};
  if (typeof state.settings.apcUrl !== 'string') state.settings.apcUrl = '';
  applyTheme();
  render();
  refreshApiKeyStates();
  refreshApc();
  maybeCheckUpdate();
}

/* ---------- conversations ---------- */
function convKey(c) { return c.kind + ':' + c.id; }
function convMessages(c) {
  return state.messages.filter((m) => m.conv === convKey(c));
}
function lastMessage(c) {
  const ms = convMessages(c);
  return ms.length ? ms[ms.length - 1] : null;
}
function avatarInner(m) {
  return m && m.avatar ? `<img src="${m.avatar}" alt="">` : esc((m ? m.name : '?').slice(0, 1));
}
function renderConvList() {
  const q = ($('#search').value || '').trim();
  const items = [];
  for (const g of state.groups) items.push({ kind: 'group', id: g.id, name: g.name, cls: 'group' });
  for (const m of state.members) items.push({ kind: 'dm', id: m.id, name: m.name, cls: m.type, off: !m.enabled, avatar: m.avatar || '' });
  $('#conv-list').innerHTML = items
    .filter((i) => !q || i.name.includes(q))
    .map((i) => {
      const last = lastMessage(i);
      const unread = state.unread[convKey(i)] || 0;
      const active = activeConv && activeConv.kind === i.kind && activeConv.id === i.id;
      return `<div class="conv ${active ? 'active' : ''}" data-kind="${i.kind}" data-id="${i.id}">
        <div class="avatar ${i.cls} ${i.off ? 'off' : ''}">${i.avatar ? `<img src="${i.avatar}" alt="">` : esc(i.name.slice(0, 1))}
          ${unread ? `<span class="badge">${unread}</span>` : ''}</div>
        <div class="meta"><div class="name">${esc(i.name)}</div>
        <div class="last">${last ? esc(last.text.slice(0, 40)) : '暂无消息'}</div></div></div>`;
    }).join('') || '<div class="empty">还没有成员<br>到「成员」页添加第一位 AI</div>';
  document.querySelectorAll('.conv').forEach((el) => {
    el.onclick = () => {
      activeConv = { kind: el.dataset.kind, id: el.dataset.id };
      state.unread[convKey(activeConv)] = 0; save();
      view = 'chat'; document.body.classList.add('in-chat');
      const m = activeConv.kind === 'dm' ? memberById(activeConv.id) : null;
      if (m && m.type === 'muse' && m.enabled) {
        renderConvList();
        openEmbedded(m.id); /* Muse DM goes straight to the embedded page */
      } else {
        closeEmbedded();
        render();
      }
    };
  });
}

/* ---------- chat ---------- */
function pushMessage(conv, from, text, kind, actionMemberId, actionType, extra) {
  const msg = { id: uid('msg'), conv: convKey(conv), from, text, kind: kind || 'text', at: Date.now() };
  if (extra) Object.assign(msg, extra);
  if (actionMemberId) msg.actionMemberId = actionMemberId;
  if (actionType) msg.actionType = actionType;
  state.messages.push(msg);
  if (!activeConv || convKey(activeConv) !== convKey(conv)) {
    state.unread[convKey(conv)] = (state.unread[convKey(conv)] || 0) + 1;
  }
  save();
  return msg;
}

async function callApiMember(member, conv, userText) {
  const history = convMessages(conv).slice(-20)
    .filter((m) => m.kind === 'text')
    .map((m) => ({ role: m.from === 'me' ? 'user' : 'assistant', content: m.text }));
  if (!history.length || history[history.length - 1].content !== userText) {
    history.push({ role: 'user', content: userText });
  }
  const system = `你是「${member.name}」，分工：${member.role || '协作'}。用中文简洁回复。`;
  const res = bridge
    ? await bridge.apiChat(member.id, [{ role: 'system', content: system }, ...history])
    : { text: '（浏览器预览模式，未调用真实 API）', tokens: 0 };
  member.usage = member.usage || { requests: 0, tokens: 0 };
  member.usage.requests += 1;
  member.usage.tokens += res.tokens || 0;
  member.usage.lastAt = Date.now();
  pushMessage(conv, member.id, res.text);
  return res;
}

/* Remember (runtime only) which API members have a saved Key, so the DM
   banner can offer 立即开启 vs 去填 Key without guessing. */
async function refreshApiKeyStates() {
  if (!bridge || !state) return;
  await Promise.all(state.members.filter((m) => m.type === 'api').map(async (m) => {
    try {
      const r = await bridge.hasKey(m.id);
      apiKeyKnown.set(m.id, !!r.has);
    } catch { /* leave unknown; banner offers both actions */ }
  }));
  updateChatBanner();
}

async function enableMemberFromChat(memberId) {
  const m = memberById(memberId);
  if (!m) return;
  if (m.type === 'api' && bridge) {
    try {
      const r = await bridge.hasKey(m.id);
      apiKeyKnown.set(m.id, !!r.has);
      if (!r.has) {
        renderMain();
        toast(`「${m.name}」还没填 API Key，先填写保存后会自动启用`);
        memberModal(m);
        return;
      }
    } catch { /* Key state unknown: still honor the explicit click. */ }
  }
  m.enabled = true;
  save(); render();
  if (m.type === 'muse') { openEmbedded(m.id); return; }
  toast(`「${m.name}」已启用，重新发送即可对话`);
}

async function sendChat() {
  const ta = $('#chat-text');
  const text = ta.value.trim();
  if (!text || !activeConv) return;
  ta.value = '';
  const localMsg = pushMessage(activeConv, 'me', text);
  /* Mirror group messages to the server thread (bound members live
     there). Fire-and-forget: local dispatch below never waits on it,
     and bound members are skipped locally so nobody replies twice. */
  const syncGroup = activeConv.kind === 'group' ? groupById(activeConv.id) : null;
  const serverSynced = !!(syncGroup && syncGroup.apcThreadId && apcConfigured());
  if (serverSynced) apcSendGroupMessage(syncGroup, text, localMsg.id);
  /* During a discussion in this group, the user's messages only join the
     context (interjecting steers the talk); @mentions do not dispatch
     extra calls, and a bare 停/停止 ends the discussion after the
     in-flight turn finishes and shows. */
  if (discussion && activeConv.kind === 'group' &&
      discussion.convKey === convKey(activeConv)) {
    if (text === '停' || text === '停止') {
      discussion.stopRequested = true;
      toast('已请求停止：当前这位发言完成后停下');
    } else if (text.includes('@') && !discussion.mentionHintShown) {
      discussion.mentionHintShown = true;
      pushMessage(activeConv, 'sys',
        '讨论进行中，你的消息已进入讨论上下文；@派活暂停，讨论结束后再 @。', 'sys');
    }
    renderMain();
    renderConvList();
    return;
  }
  renderMain();
  const targets = [];
  if (activeConv.kind === 'dm') {
    const m = memberById(activeConv.id);
    if (m) targets.push(m);
  } else {
    const g = groupById(activeConv.id);
    const pool = (g ? g.memberIds : []).map(memberById).filter(Boolean);
    const mentions = parseMentions(text, pool);
    if (mentions.some((m) => m.mentionAll)) {
      /* @所有人: expand to every enabled member; disabled ones are
         skipped and named in one system message. */
      const skipped = pool.filter((m) => !m.enabled);
      targets.push(...pool.filter((m) => m.enabled));
      if (skipped.length) {
        pushMessage(activeConv, 'sys',
          `@所有人 已跳过已关闭成员：${skipped.map((m) => m.name).join('、')}。`, 'sys');
      }
      if (!targets.length) {
        pushMessage(activeConv, 'sys', '@所有人：本群没有已启用成员，未派活。先在成员页打开开关。', 'sys');
        renderMain(); return;
      }
    } else {
      targets.push(...mentions);
      if (!targets.length) {
        if (!serverSynced) {
          pushMessage(activeConv, 'sys', '群里 @成员 才会派活，例如 @DeepSeek，或 @所有人。Muse 成员请打开他的对话页自己打字发送。', 'sys');
        }
        renderMain(); return;
      }
    }
  }
  let needsRender = false;
  for (const m of targets) {
    const route = groupDispatchRoute(m, serverSynced, apcActiveIds());
    if (route === 'pending') {
      /* Bound Muse member not activated on the server yet: nobody can
         answer for her locally. (Pending API members route 'local'
         and answer by direct API call below, no misleading hint.) */
      needsRender = true;
      pushMessage(activeConv, 'sys',
        `「${m.name}」在群聊服务器上还没激活（待配对），这条 @她收不到。接入激活后先点群头同步，再 @她。`,
        'sys', null, 'apc-retry');
      continue;
    }
    if (route === 'server') {
      /* Reached via the server thread mention; reply polls back in.
         No local API call / no open-page prompt, so no double reply. */
      if (!m.enabled) {
        needsRender = true;
        pushMessage(activeConv, 'sys', `「${m.name}」已关闭，未派活。`, 'sys', m.id, 'enable');
        continue;
      }
      state.tasks.push({ id: uid('task'), title: text.slice(0, 60), memberId: m.id,
        status: '进行中', createdAt: Date.now(), source: 'apc' });
      save();
      continue;
    }
    if (m.type === 'muse') {
      needsRender = true;
      pushMessage(activeConv, 'sys',
        `「${m.name}」是 Muse 账号成员，在他的对话页里自己打字发送。`, 'sys', m.id, 'open-embed');
      continue;
    }
    if (!m.enabled) {
      needsRender = true;
      pushMessage(activeConv, 'sys', `「${m.name}」已关闭，未调用。`, 'sys', m.id, 'enable');
      continue;
    }
    if (bridge && apiKeyKnown.get(m.id) === false) {
      needsRender = true;
      pushMessage(activeConv, 'sys', `「${m.name}」还没填 API Key，未调用。`, 'sys', m.id, 'fill-key');
      continue;
    }
    let task = null;
    if (activeConv.kind === 'group') {
      task = { id: uid('task'), title: text.slice(0, 60), memberId: m.id, status: '进行中',
        createdAt: Date.now(), source: 'group' };
      state.tasks.push(task); save();
    }
    try {
      await callApiMember(m, activeConv, text);
      if (task) { task.status = '待验收'; save(); }
    } catch (e) {
      pushMessage(activeConv, 'sys', `「${m.name}」调用失败：${cleanErrorMessage(e)}`, 'sys');
      if (task) { task.status = '已阻塞'; task.note = cleanErrorMessage(e); save(); }
    }
    renderMain();
    needsRender = false;
  }
  /* Disabled / no-Key system messages must appear immediately, not on the
     next render (the loop above only re-renders after a real API call). */
  if (needsRender) renderMain();
  renderConvList();
}

/* Re-render the chat without eating text the user is typing meanwhile. */
function renderMainPreservingDraft() {
  const ta = $('#chat-text');
  const draft = ta ? ta.value : null;
  const focused = ta && document.activeElement === ta;
  renderMain();
  if (draft) {
    const next = $('#chat-text');
    if (next) {
      next.value = draft;
      if (focused) next.focus();
    }
  }
  renderConvList();
}

async function startDiscussion() {
  if (discussion) { toast('已有讨论进行中，先等它结束或停止'); return; }
  if (!activeConv || activeConv.kind !== 'group') return;
  const ta = $('#chat-text');
  const topic = ta ? ta.value.trim() : '';
  if (!topic) { toast('先在输入框写好讨论话题，再点「开始讨论」'); if (ta) ta.focus(); return; }
  const pickedIds = [...document.querySelectorAll('.discuss-check:checked')].map((el) => el.value);
  const participants = pickedIds.map(memberById)
    .filter((m) => m && m.type === 'api' && m.enabled);
  if (!participants.length) { toast('至少选一位已启用的 API 成员参与讨论'); return; }
  const conv = { kind: 'group', id: activeConv.id };
  discussPanelOpen = false;
  if (ta) ta.value = '';
  closeMentionPop();
  pushMessage(conv, 'me', topic);
  pushMessage(conv, 'sys',
    `讨论开始：${participants.map((m) => m.name).join('、')} 持续轮流发言。` +
    '在群里发「停」或点「停止讨论」结束；你插话会进入后续上下文。', 'sys');
  discussion = { conv, convKey: convKey(conv),
    participantIds: participants.map((m) => m.id), completed: 0,
    currentName: participants[0].name, stopRequested: false, mentionHintShown: false };
  renderMainPreservingDraft();
  let result;
  try {
    result = await runDiscussion({
      participants,
      shouldStop: () => !discussion || discussion.stopRequested,
      speak: async (member) => {
        if (discussion) discussion.currentName = member.name;
        if (activeConv && convKey(activeConv) === convKey(conv)) renderMainPreservingDraft();
        const messages = buildDiscussionMessages({
          member, participants,
          messages: convMessages(conv),
          nameOf: (id) => (memberById(id) || {}).name || '成员',
        });
        const res = bridge
          ? await bridge.apiChat(member.id, messages)
          : { text: `（浏览器预览模式，${member.name} 未调用真实 API）`, tokens: 0 };
        member.usage = member.usage || { requests: 0, tokens: 0 };
        member.usage.requests += 1;
        member.usage.tokens += res.tokens || 0;
        member.usage.lastAt = Date.now();
        pushMessage(conv, member.id, res.text);
        if (discussion) discussion.completed += 1;
        save();
        if (activeConv && convKey(activeConv) === convKey(conv)) renderMainPreservingDraft();
        else renderConvList();
      },
      onFailure: (member, e, leaves) => {
        pushMessage(conv, 'sys',
          `「${member.name}」发言失败，已跳过：${cleanErrorMessage(e)}` +
          (leaves ? '。连续失败两次，退出本次讨论。' : ''), 'sys');
        if (activeConv && convKey(activeConv) === convKey(conv)) renderMainPreservingDraft();
        else renderConvList();
      },
    });
  } finally {
    const wasStopped = discussion && discussion.stopRequested;
    discussion = null;
    if (result) {
      pushMessage(conv, 'sys', result.allFailed
        ? `讨论结束：参与者都调用失败退出，共发言 ${result.completed} 次。`
        : `讨论已停止，共发言 ${result.completed} 次。`, 'sys');
    }
    renderMainPreservingDraft();
  }
}

function chatBannerHtml() {
  if (!activeConv || activeConv.kind !== 'dm') return '';
  const m = memberById(activeConv.id);
  if (!m) return '';
  if (m.type === 'muse' && !m.enabled) {
    return `<span>「${esc(m.name)}」已关闭，启用后才能打开他的对话页。</span>
      <button class="btn" data-enable-member="${m.id}">立即开启</button>`;
  }
  if (m.type !== 'api') return '';
  const hasKey = apiKeyKnown.get(m.id);
  if (!m.enabled && hasKey === true) {
    return `<span>「${esc(m.name)}」未启用，Key 已填好，开启后即可对话。</span>
      <button class="btn" data-enable-member="${m.id}">立即开启</button>`;
  }
  if (!m.enabled && hasKey === false) {
    return `<span>「${esc(m.name)}」未启用，也还没填 API Key。</span>
      <button class="btn" data-banner-settings="${m.id}">去填 Key</button>`;
  }
  if (!m.enabled) {
    /* Key state not confirmed yet: show the banner now, offer both paths;
       bindChat re-checks and narrows it to the right single button. */
    return `<span>「${esc(m.name)}」未启用，开启后才能对话。</span>
      <button class="btn" data-enable-member="${m.id}">立即开启</button>
      <button class="btn ghost" data-banner-settings="${m.id}">去填 Key</button>`;
  }
  if (bridge && hasKey === false) {
    return `<span>「${esc(m.name)}」还没填 API Key，填好保存后即可对话。</span>
      <button class="btn" data-banner-settings="${m.id}">去填 Key</button>`;
  }
  return '';
}

/* Refresh only the banner node (after async Key checks) and rebind buttons. */
function updateChatBanner() {
  if (view !== 'chat' || embedMemberId) return;
  const banner = $('#chat-banner');
  if (!banner) return;
  const html = chatBannerHtml();
  if (html) {
    banner.innerHTML = html;
    banner.hidden = false;
  } else {
    banner.innerHTML = '';
    banner.hidden = true;
  }
  bindChatActions();
}

function renderChat() {
  if (!activeConv) return '<div class="empty">选择左侧会话</div>';
  const dm = activeConv.kind === 'dm' ? memberById(activeConv.id) : null;
  const title = activeConv.kind === 'group'
    ? (groupById(activeConv.id) || {}).name
    : (dm || {}).name;
  const msgs = convMessages(activeConv).map((m) => {
    if (m.kind === 'sys') {
      let btn = '';
      const actionMember = m.actionMemberId ? memberById(m.actionMemberId) : null;
      if (m.actionType === 'enable' && actionMember && !actionMember.enabled) {
        btn = `<button class="btn" data-enable-member="${actionMember.id}">立即开启</button>`;
      } else if (m.actionType === 'fill-key' && actionMember) {
        btn = `<button class="btn" data-banner-settings="${actionMember.id}">去填 Key</button>`;
      } else if (m.actionType === 'apc-retry') {
        btn = '<button class="btn" data-apc-retry="1">重试同步</button>';
      } else if (m.actionMemberId) {
        btn = `<button class="btn" data-open-embed="${m.actionMemberId}">打开该成员对话</button>`;
      } else if (/已关闭，未调用/.test(m.text)) {
        /* Messages saved before action buttons existed stay actionable. */
        const name = (m.text.match(/「([^」]+)」/) || [])[1];
        const legacy = state.members.find((x) => x.name === name && !x.enabled);
        if (legacy) btn = `<button class="btn" data-enable-member="${legacy.id}">立即开启</button>`;
      }
      return `<div class="msg sys">${esc(m.text)}${btn}</div>`;
    }
    const who = m.from === 'me' ? '' : `<div class="who">${esc(m.senderName || (memberById(m.from) || {}).name || '')}</div>`;
    return `<div class="msg ${m.from === 'me' ? 'me' : 'them'}">${who}${esc(m.text)}</div>`;
  }).join('');
  const banner = chatBannerHtml();
  const isGroup = activeConv.kind === 'group';
  const discussingHere = discussion && discussion.convKey === convKey(activeConv);
  const statusBar = discussingHere
    ? `<div id="discuss-status"><span class="discuss-dot"></span>
        <span class="grow">讨论中 · 已发言 ${discussion.completed} 次 · ${esc(discussion.currentName || '')} 正在发言…
        在群里发「停」也可结束</span>
        <button class="btn ghost" id="btn-discuss-stop" ${discussion.stopRequested ? 'disabled' : ''}>
        ${discussion.stopRequested ? '停止中…' : '停止讨论'}</button></div>`
    : '';
  const grp = isGroup ? groupById(activeConv.id) : null;
  const syncTag = !grp ? ''
    : grp.apcThreadId
      ? (grp.apcSyncError
        ? `<span class="tag red">同步失败</span><button class="btn ghost" data-apc-retry="1">重试</button>`
        : '<span class="tag">服务器已同步</span>')
      : (apcConfigured() && groupBoundMembers(grp).length
        ? '<button class="btn ghost" data-apc-retry="1">同步到服务器</button>' : '');
  return `<div class="pane-head"><h2>${esc(title || '')}</h2>
      ${syncTag}
      ${isGroup ? '<button class="btn ghost" id="btn-group-members">群成员</button>' : ''}
      ${dm && dm.type === 'muse' ? `<button class="btn" data-open-embed="${dm.id}">打开对话</button>` : ''}
    </div>
    ${banner ? `<div id="chat-banner" role="alert">${banner}</div>` : '<div id="chat-banner" hidden></div>'}
    <div id="chat-msgs">${msgs || '<div class="empty">暂无消息</div>'}</div>
    ${statusBar}
    <div id="chat-input">
      <div id="mention-pop" hidden></div>
      ${isGroup ? discussPanelHtml() : ''}
      <textarea id="chat-text" placeholder="${isGroup ? '输入消息，@成员 派活；写好话题点「讨论」多轮聊…' : '输入消息…'}"></textarea>
      ${isGroup ? `<button class="btn ghost" id="btn-discuss" ${discussion ? 'disabled' : ''}>${discussion ? '讨论中…' : '讨论'}</button>` : ''}
      <button class="btn" id="btn-send">发送</button>
    </div>`;
}

/* Eligible discussion speakers: enabled API members of this group.
   Muse account members never auto-speak (no injection / scraping). */
function discussionCandidates() {
  if (!activeConv || activeConv.kind !== 'group') return [];
  const g = groupById(activeConv.id);
  return (g ? g.memberIds : []).map(memberById)
    .filter((m) => m && m.type === 'api' && m.enabled);
}

function discussPanelHtml() {
  const candidates = discussionCandidates();
  const rows = candidates.map((m) => {
    const noKey = bridge && apiKeyKnown.get(m.id) === false;
    return `<label class="discuss-member ${noKey ? 'off' : ''}">
      <input type="checkbox" class="discuss-check" value="${m.id}" ${noKey ? 'disabled' : 'checked'}>
      <span class="avatar mention-avatar">${avatarInner(m)}</span>
      <span class="grow">${esc(m.name)}<span class="sub"> ${esc(m.role || 'API 成员')}${noKey ? ' · 还没填 API Key' : ''}</span></span>
    </label>`;
  }).join('');
  return `<div id="discuss-panel" ${discussPanelOpen && !discussion ? '' : 'hidden'}>
    <div class="discuss-title">多轮讨论</div>
    <div class="sub">话题就是输入框内容。开始后参与者持续轮流发言、互相接话，在群里发「停」或点「停止讨论」按钮结束；每次发言一次 API 调用。Muse 账号成员不参与自动讨论。讨论不建任务卡，token 用量照常累计。</div>
    <div class="discuss-members">${rows || '<div class="sub">本群还没有已启用的 API 成员，先到成员页添加并打开开关。</div>'}</div>
    <div class="row mt"><span class="sub grow" id="discuss-estimate"></span>
      <button class="btn ghost" id="btn-discuss-cancel">取消</button>
      <button class="btn" id="btn-discuss-start">开始讨论</button></div>
  </div>`;
}

function updateDiscussEstimate() {
  const est = $('#discuss-estimate');
  if (!est) return;
  const n = document.querySelectorAll('.discuss-check:checked').length;
  est.textContent = n ? `${n} 位参与者轮流发言，发「停」结束` : '至少选一位参与者';
  const start = $('#btn-discuss-start');
  if (start) start.disabled = !n;
}
/* ---------- WeChat-style @mention picker (group chat only) ---------- */
let mentionState = null; /* { start, query, items, index } while the popup is open */

function mentionItems(query) {
  const g = groupById(activeConv.id);
  const pool = (g ? g.memberIds : []).map(memberById).filter(Boolean);
  const q = query.toLowerCase();
  const items = [];
  if (!q || '所有人'.includes(q)) {
    items.push({ kind: 'all', name: '所有人', sub: '通知本群全部已启用成员' });
  }
  for (const m of pool) {
    if (q && !m.name.toLowerCase().includes(q)) continue;
    const typeLabel = m.type === 'muse' ? 'Muse 账号' : 'API 成员';
    items.push({ kind: 'member', member: m, name: m.name,
      sub: [typeLabel, m.role, m.enabled ? '' : '已关闭'].filter(Boolean).join(' · ') });
  }
  return items;
}

function closeMentionPop() {
  mentionState = null;
  const pop = $('#mention-pop');
  if (pop) { pop.hidden = true; pop.innerHTML = ''; }
}

function renderMentionPop() {
  const pop = $('#mention-pop');
  if (!pop || !mentionState) return;
  pop.innerHTML = mentionState.items.map((it, idx) => {
    const off = it.kind === 'member' && !it.member.enabled;
    const avatar = it.kind === 'all' ? '全' : avatarInner(it.member);
    return `<div class="mention-item ${idx === mentionState.index ? 'active' : ''} ${off ? 'off' : ''}"
        data-mention-idx="${idx}">
      <div class="avatar mention-avatar ${off ? 'off' : ''}">${avatar}</div>
      <div class="meta"><div class="name">${esc(it.name)}</div>
      <div class="last">${esc(it.sub)}</div></div></div>`;
  }).join('');
  pop.hidden = false;
  pop.querySelectorAll('[data-mention-idx]').forEach((el) => {
    const idx = Number(el.dataset.mentionIdx);
    el.onmouseenter = () => {
      if (mentionState && mentionState.index !== idx) { mentionState.index = idx; renderMentionPop(); }
    };
    /* mousedown (not click) + preventDefault keeps textarea focus/selection. */
    el.onmousedown = (e) => { e.preventDefault(); pickMention(idx); };
  });
  const active = pop.querySelector('.mention-item.active');
  if (active) active.scrollIntoView({ block: 'nearest' });
}

/* Detect an in-progress "@query" right before the cursor and refresh the popup. */
function updateMentionPop(ta) {
  if (!activeConv || activeConv.kind !== 'group') { closeMentionPop(); return; }
  const pos = ta.selectionStart;
  if (pos == null || pos !== ta.selectionEnd) { closeMentionPop(); return; }
  const match = ta.value.slice(0, pos).match(/@([^\s@]*)$/);
  if (!match) { closeMentionPop(); return; }
  const items = mentionItems(match[1]);
  if (!items.length) { closeMentionPop(); return; }
  const prevIndex = mentionState ? mentionState.index : 0;
  mentionState = { start: pos - match[0].length, query: match[1], items,
    index: Math.min(prevIndex, items.length - 1) };
  renderMentionPop();
}

function pickMention(idx) {
  const ta = $('#chat-text');
  if (!ta || !mentionState) return;
  const item = mentionState.items[idx];
  if (!item) return;
  const pos = ta.selectionStart;
  const insert = '@' + item.name + ' ';
  ta.value = ta.value.slice(0, mentionState.start) + insert + ta.value.slice(pos);
  const caret = mentionState.start + insert.length;
  closeMentionPop();
  ta.focus();
  ta.setSelectionRange(caret, caret);
}

function bindChatActions() {
  document.querySelectorAll('[data-open-embed]').forEach((el) => {
    el.onclick = () => openEmbedded(el.dataset.openEmbed);
  });
  document.querySelectorAll('[data-banner-settings]').forEach((el) => {
    el.onclick = () => memberModal(memberById(el.dataset.bannerSettings));
  });
  document.querySelectorAll('[data-enable-member]').forEach((el) => {
    el.onclick = () => enableMemberFromChat(el.dataset.enableMember);
  });
  document.querySelectorAll('[data-apc-retry]').forEach((el) => {
    el.onclick = async () => {
      if (!activeConv || activeConv.kind !== 'group') return;
      if (!apc.connected) await refreshApc();
      await apcSyncGroup(groupById(activeConv.id));
    };
  });
}

function bindChat() {
  const btn = $('#btn-send'); if (btn) btn.onclick = sendChat;
  const ta = $('#chat-text');
  closeMentionPop();
  if (ta) {
    ta.oninput = () => updateMentionPop(ta);
    ta.onclick = () => updateMentionPop(ta);
    ta.onblur = () => closeMentionPop();
    ta.onkeydown = (e) => {
      if (e.isComposing) return; /* IME candidate selection, not a command */
      if (mentionState) {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          const n = mentionState.items.length;
          mentionState.index = (mentionState.index + (e.key === 'ArrowDown' ? 1 : -1) + n) % n;
          renderMentionPop();
          return;
        }
        if (e.key === 'Enter' || e.key === 'Tab') {
          e.preventDefault();
          pickMention(mentionState.index);
          return;
        }
        if (e.key === 'Escape') { e.preventDefault(); closeMentionPop(); return; }
      }
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendChat(); }
    };
  }
  const gm = $('#btn-group-members');
  if (gm) gm.onclick = () => groupMembersModal(activeConv.id);
  const discussBtn = $('#btn-discuss');
  if (discussBtn) discussBtn.onclick = () => {
    discussPanelOpen = !discussPanelOpen;
    const panel = $('#discuss-panel');
    if (panel) panel.hidden = !discussPanelOpen;
    if (discussPanelOpen) updateDiscussEstimate();
  };
  const discussCancel = $('#btn-discuss-cancel');
  if (discussCancel) discussCancel.onclick = () => {
    discussPanelOpen = false;
    const panel = $('#discuss-panel');
    if (panel) panel.hidden = true;
  };
  const discussStart = $('#btn-discuss-start');
  if (discussStart) discussStart.onclick = startDiscussion;
  document.querySelectorAll('.discuss-check').forEach((el) => {
    el.onchange = updateDiscussEstimate;
  });
  if (discussPanelOpen) updateDiscussEstimate();
  const discussStop = $('#btn-discuss-stop');
  if (discussStop) discussStop.onclick = () => {
    if (!discussion) return;
    discussion.stopRequested = true;
    toast('已请求停止：当前这位发言完成后停下');
    renderMainPreservingDraft();
  };
  bindChatActions();
  /* API DM: check whether a Key is saved, then show/clear the banner. */
  if (bridge && activeConv && activeConv.kind === 'dm') {
    const m = memberById(activeConv.id);
    if (m && m.type === 'api') {
      const convAtCheck = convKey(activeConv);
      bridge.hasKey(m.id).then((r) => {
        apiKeyKnown.set(m.id, !!r.has);
        if (view === 'chat' && activeConv && convKey(activeConv) === convAtCheck && !embedMemberId) {
          updateChatBanner();
        }
      }).catch(() => {});
    }
  }
  const box = $('#chat-msgs'); if (box) box.scrollTop = box.scrollHeight;
}

/* ---------- AgentPeerChat group server (v2.4) ----------
   拉群自动创建: a local group with bound members gets a matching server
   thread; group messages sync out with mentions, Agent replies poll back
   in. Owner key stays in the main process (safeStorage), never here. */
function apcConfigured() {
  return !!(bridge && state.settings && state.settings.apcUrl);
}
function apcPrincipal(id) {
  return apc.principals.find((p) => p.id === id) || null;
}
/* Server-activated principal ids. Pending-pairing identities
   (active=0, e.g. bridge members not paired yet) must never be sent
   to create-thread/add-members/mentions: the real server rejects
   the whole call with 400 invalid_recipient/invalid_mentions. */
function apcActiveIds() {
  return apc.principals.filter((p) => p.active === 1).map((p) => p.id);
}
function groupBoundMembers(g) {
  return (g ? g.memberIds : []).map(memberById).filter(Boolean)
    .filter((m) => boundPrincipalId(m));
}

async function refreshApc() {
  if (!apcConfigured()) { apc.connected = false; return; }
  try {
    const hk = await bridge.apcHasKey();
    apc.hasKey = !!hk.has;
    if (!apc.hasKey) { apc.connected = false; apc.error = '还没填 owner access key'; return; }
    const r = await bridge.apcTest(state.settings.apcUrl, '');
    apc.me = r.me; apc.principals = r.principals || [];
    apc.connected = true; apc.error = ''; apc.failures = 0;
    await apcAutoBindAndLock();
    scheduleApcPoll(1000);
  } catch (e) {
    apc.connected = false;
    apc.error = cleanErrorMessage(e);
  }
  if (view === 'settings' || view === 'chat') renderMainPreservingDraft();
}

/* Exact-name auto-binding for unbound members, then least-privilege:
   any bound active Agent still holding invite/login-help delegation
   gets both withdrawn automatically (Abe: 关掉，实验最小权限). */
async function apcAutoBindAndLock() {
  const matched = matchAgentBindings(state.members, apc.principals);
  let changed = false;
  for (const [memberId, principalId] of Object.entries(matched)) {
    const m = memberById(memberId);
    if (m) { m.apcPrincipalId = principalId; changed = true; }
  }
  if (changed) save();
  for (const m of state.members) {
    const pid = boundPrincipalId(m);
    const p = pid ? apcPrincipal(pid) : null;
    if (p && p.active === 1 && (p.can_invite_agents === 1 || p.can_help_owner_login === 1)) {
      try {
        const r = await bridge.apcLockPermissions(pid);
        if (r.principal) {
          const i = apc.principals.findIndex((x) => x.id === pid);
          if (i >= 0) apc.principals[i] = r.principal;
        }
      } catch (e) {
        toast(`「${m.name}」权限自动关闭失败，请到群聊服务器网页手动关：${cleanErrorMessage(e)}`);
      }
    }
  }
}

/* Create (or repair) the server thread for a local group. Failure never
   blocks the local group: it lands as a system message with a retry. */
async function apcSyncGroup(g, opts) {
  const quiet = opts && opts.quiet;
  if (!g) return false;
  const conv = { kind: 'group', id: g.id };
  if (!apcConfigured() || !apc.connected) {
    if (!quiet) pushMessage(conv, 'sys',
      '群聊服务器未连接，未同步。先到设置「群聊服务器」填地址和 owner key 并测试连接。',
      'sys', null, 'apc-retry');
    return false;
  }
  /* Refresh the directory first: bindings/activation may have changed
     since the last connection test (e.g. a bridge just paired). */
  try {
    const r = await bridge.apcPrincipals();
    if (r && r.principals) apc.principals = r.principals;
    await apcAutoBindAndLock();
  } catch { /* stale directory still filters pending members out */ }
  const groupMembers = g.memberIds.map(memberById).filter(Boolean);
  const ids = apcThreadMemberIds(groupMembers, apcActiveIds());
  const pending = apcPendingMembers(groupMembers, apcActiveIds());
  if (!ids.length) {
    if (!quiet) pushMessage(conv, 'sys', pending.length
      ? `本群绑定成员（${pending.map((m) => m.name).join('、')}）在服务器上还没激活（待配对），未同步。他们接入激活后点「重试同步」即可。`
      : '本群还没有绑定到服务器的成员，未同步。先到设置「群聊服务器」绑定成员。',
      'sys', null, pending.length ? 'apc-retry' : null);
    return false;
  }
  try {
    if (!g.apcThreadId) {
      const r = await bridge.apcCreateThread(g.name, ids);
      g.apcThreadId = r.thread.id;
      g.apcCursor = g.apcCursor || 0;
      g.apcSyncError = '';
      save();
      pushMessage(conv, 'sys',
        `已自动在群聊服务器创建对应群组（${groupMembers.filter((m) => ids.includes(boundPrincipalId(m))).map((m) => m.name).join('、')}），@他们即可在群里收到回复。` +
        (pending.length ? `「${pending.map((m) => m.name).join('、')}」还没激活，暂未加入服务器群，激活后点群头「同步到服务器/重试」补入。` : ''),
        'sys', null, pending.length ? 'apc-retry' : null);
    } else {
      await bridge.apcAddMembers(g.apcThreadId, ids);
      g.apcSyncError = '';
      save();
      if (!quiet) pushMessage(conv, 'sys',
        '已同步到群聊服务器，群成员已对齐。' +
        (pending.length ? `「${pending.map((m) => m.name).join('、')}」还没激活，暂未加入，激活后重试同步补入。` : ''),
        'sys', null, pending.length ? 'apc-retry' : null);
    }
    scheduleApcPoll(500);
    renderMainPreservingDraft(); renderConvList();
    return true;
  } catch (e) {
    g.apcSyncError = cleanErrorMessage(e);
    save();
    pushMessage(conv, 'sys',
      `同步到群聊服务器失败：${g.apcSyncError}。本地群聊不受影响，可稍后重试。`,
      'sys', null, 'apc-retry');
    renderMainPreservingDraft();
    return false;
  }
}

/* Mirror one outgoing group message to the server thread. Mentions only
   when someone bound is @-named (or @所有人); a plain message syncs
   without mentions so the server delivers it to everyone. */
async function apcSendGroupMessage(g, text, localMsgId) {
  if (!g || !g.apcThreadId || !apcConfigured()) return false;
  const pool = g.memberIds.map(memberById).filter(Boolean);
  try {
    const r = await bridge.apcSend({
      threadId: g.apcThreadId,
      content: text,
      mentions: apcMentionIds(text, pool, apcActiveIds()),
      idempotencyKey: 'client-' + localMsgId,
    });
    if (r.message && r.message.seq) {
      g.apcCursor = Math.max(g.apcCursor || 0, r.message.seq);
      const local = state.messages.find((m) => m.id === localMsgId);
      if (local) local.remoteId = r.message.id;
      save();
    }
    if (g.apcSyncError) { g.apcSyncError = ''; save(); }
    return true;
  } catch (e) {
    g.apcSyncError = cleanErrorMessage(e);
    save();
    pushMessage({ kind: 'group', id: g.id }, 'sys',
      `这条消息没同步到群聊服务器：${g.apcSyncError}。被 @的服务器成员可能没收到。`,
      'sys', null, 'apc-retry');
    renderMainPreservingDraft();
    return false;
  }
}

function scheduleApcPoll(delay) {
  if (apc.timer) clearTimeout(apc.timer);
  const base = (state.settings && state.settings.apcPollMs) || 20000;
  const wait = delay != null ? delay
    : Math.min(base * Math.pow(2, apc.failures), 120000);
  apc.timer = setTimeout(apcPoll, wait);
}

/* Pull new server messages into local groups. Deduped by remote id;
   own messages (owner principal) and already-shown ones are skipped. */
async function apcPoll() {
  if (!apcConfigured() || !apc.connected || apc.pulling) {
    if (apcConfigured()) scheduleApcPoll();
    return;
  }
  const groups = state.groups.filter((g) => g.apcThreadId);
  if (!groups.length) { scheduleApcPoll(); return; }
  apc.pulling = true;
  let anyNew = false;
  try {
    for (const g of groups) {
      let after = g.apcCursor || 0;
      for (let page = 0; page < 5; page++) {
        const r = await bridge.apcPull(g.apcThreadId, after);
        const threadMembers = (r.thread && r.thread.members) || [];
        for (const item of r.items) {
          after = Math.max(after, item.seq || 0);
          if (apc.me && item.sender_id === apc.me.id) continue;
          if (state.messages.some((m) => m.remoteId === item.id)) continue;
          if (item.type !== 'text') continue;
          const senderMember = state.members.find(
            (m) => boundPrincipalId(m) === item.sender_id);
          const senderPrincipal = apcPrincipal(item.sender_id) ||
            threadMembers.find((p) => p.id === item.sender_id);
          pushMessage({ kind: 'group', id: g.id },
            senderMember ? senderMember.id : 'apc:' + item.sender_id,
            String(item.content == null ? '' : item.content), 'text', null, null,
            { remoteId: item.id,
              senderName: senderMember ? senderMember.name
                : (senderPrincipal ? senderPrincipal.name : '服务器成员'),
              at: item.created_at ? Date.parse(item.created_at) || Date.now() : Date.now() });
          anyNew = true;
          /* A bound member replying completes their pending group task. */
          if (senderMember) {
            const task = [...state.tasks].reverse().find((t) =>
              t.memberId === senderMember.id && t.status === '进行中' && t.source === 'apc');
            if (task) task.status = '待验收';
          }
        }
        if (!r.hasMore) break;
      }
      if (after !== (g.apcCursor || 0)) { g.apcCursor = after; save(); }
      if (g.apcSyncError) { g.apcSyncError = ''; save(); }
    }
    apc.failures = 0;
  } catch (e) {
    apc.failures += 1;
    apc.error = cleanErrorMessage(e);
  } finally {
    apc.pulling = false;
    scheduleApcPoll();
  }
  if (anyNew) { renderMainPreservingDraft(); renderConvList(); }
}

/* Invite link for an unbound member: shown once for copying, never
   logged or persisted. The pending principal is bound right away so
   activation is picked up and permissions auto-locked on next refresh. */
async function apcInviteMember(member) {
  if (!apc.connected) { toast('先连接群聊服务器（设置里测试连接）'); return; }
  try {
    const r = await bridge.apcInvite(member.name);
    if (r.principal && r.principal.id) {
      member.apcPrincipalId = r.principal.id;
      delete member.apcUnbound;
      save();
    }
    modal(`<h3>「${esc(member.name)}」的接入邀请</h3>
      <div class="sub" style="line-height:1.7">把下面链接发给该成员（或其桥接程序）配对接入，24 小时内有效、只能用一次。接入激活后客户端会自动关掉他的邀请/协助登录权限（最小权限）。链接不要公开。</div>
      <label class="f">邀请链接</label>
      <input type="text" id="apc-invite-url" readonly value="${esc(r.url)}">
      <div class="row mt" style="justify-content:flex-end">
        <button class="btn ghost" id="btn-cancel">关闭</button>
        <button class="btn" id="btn-copy-invite">复制链接</button></div>`);
    $('#btn-cancel').onclick = () => { closeModal(); renderMain(); };
    $('#btn-copy-invite').onclick = async () => {
      const input = $('#apc-invite-url');
      input.select();
      try { await navigator.clipboard.writeText(input.value); toast('邀请链接已复制'); }
      catch { document.execCommand('copy'); toast('邀请链接已复制'); }
    };
  } catch (e) { toast(cleanErrorMessage(e)); }
}

/* ---------- members ---------- */
function quotaHtml(m) {
  if (m.type === 'api') {
    const u = m.usage || { requests: 0, tokens: 0 };
    return `<div class="sub mt">请求 ${u.requests} 次 · token 累计 ${u.tokens}` +
      (u.balance ? ` · 余额 ${esc(u.balance.currency)} ${esc(u.balance.total)}` : '') + '</div>';
  }
  const q = m.quota || {};
  const st = quotaStatus(q);
  const bar = (label, v) => typeof v === 'number'
    ? `<div class="sub">${label}剩余 ${v}%</div><div class="quota-bar"><div class="quota-fill ${v <= 15 ? 'low' : ''}" style="width:${Math.max(0, Math.min(100, v))}%"></div></div>` : '';
  return `<div class="mt">${bar('周额度', q.weekly)}${bar('额外额度', q.extra)}${bar('视频额度', q.video)}
    <div class="sub">${q.resetAt ? '重置：' + esc(q.resetAt.replace('T', ' ')) + ' · ' : ''}` +
    `${q.updatedAt ? '更新于 ' + new Date(q.updatedAt).toLocaleString() : '额度未填写'}` +
    `${st.expired ? ' <span class="tag red">已过期</span>' : ''}${st.low ? ' <span class="tag red">额度低</span>' : ''}</div></div>`;
}

function renderMembers() {
  const cards = state.members.map((m) => `
    <div class="card">
      <div class="row"><div class="avatar ${m.type} ${m.enabled ? '' : 'off'}">${avatarInner(m)}</div>
        <div class="grow"><h3>${esc(m.name)}</h3>
        <div class="sub">${m.type === 'muse' ? 'Muse 账号' : 'API · ' + esc(m.providerName || '')} · ${esc(m.group || '协作')} · ${esc(m.role || '')}${boundPrincipalId(m) ? ' · <span class="tag">已绑定群聊服务器</span>' : ''}</div></div>
        <label class="switch"><input type="checkbox" data-enable="${m.id}" ${m.enabled ? 'checked' : ''}><span></span></label>
      </div>
      ${quotaHtml(m)}
      <div class="row mt">
        ${m.type === 'muse' ? `<button class="btn" data-open="${m.id}">打开对话</button>
        <button class="btn ghost" data-clear="${m.id}">清除登录态</button>` : ''}
        ${m.type === 'api' && m.balanceUrl ? `<button class="btn ghost" data-balance="${m.id}">查余额</button>` : ''}
        <button class="btn ghost" data-edit="${m.id}">编辑</button>
        <button class="btn ghost" data-del="${m.id}">删除</button>
      </div>
    </div>`).join('');
  return `<div class="pane-head"><h2>成员</h2><div class="row">
      <button class="btn ghost" id="btn-add-api">添加 API 成员</button>
      <button class="btn" id="btn-add-member">添加 Muse 账号</button></div></div>
    <div class="scroll">${state.members.length
      ? `<div class="grid">${cards}</div>`
      : '<div class="empty">还没有成员<br>点「添加 Muse 账号」直接打开 muse.ai 登录页<br><br><button class="btn" id="btn-add-member-empty">添加 Muse 账号</button> <button class="btn ghost" id="btn-add-api-empty">添加 API 成员</button></div>'}</div>`;
}

function addMuseDirect() {
  const n = state.members.filter((m) => m.type === 'muse').length + 1;
  const rec = { id: uid('member'), type: 'muse', name: '账号' + n, group: '协作',
    role: '', enabled: true, createdAt: Date.now(),
    quota: { weekly: null, extra: null, video: null, resetAt: '', updatedAt: Date.now() } };
  state.members.push(rec);
  save(); render();
  openEmbedded(rec.id); /* straight to the muse.ai login page, rename later via 编辑 */
}

function bindMembers() {
  $('#btn-add-member').onclick = addMuseDirect;
  const emptyBtn = $('#btn-add-member-empty');
  if (emptyBtn) emptyBtn.onclick = addMuseDirect;
  const apiBtn = $('#btn-add-api');
  if (apiBtn) apiBtn.onclick = () => memberModal(null, 'api');
  const apiEmptyBtn = $('#btn-add-api-empty');
  if (apiEmptyBtn) apiEmptyBtn.onclick = () => memberModal(null, 'api');
  document.querySelectorAll('[data-enable]').forEach((el) => {
    el.onchange = () => {
      const m = memberById(el.dataset.enable);
      m.enabled = el.checked; save();
      if (!el.checked && bridge) bridge.hideMember(m.id).catch(() => {});
      if (!el.checked && embedMemberId === m.id) closeEmbedded();
      render();
    };
  });
  document.querySelectorAll('[data-open]').forEach((el) => {
    el.onclick = () => openEmbedded(el.dataset.open);
  });
  document.querySelectorAll('[data-clear]').forEach((el) => {
    el.onclick = async () => {
      const m = memberById(el.dataset.clear);
      if (!confirm(`清除「${m.name}」的登录态？下次打开对话页需要重新登录。`)) return;
      if (embedMemberId === m.id) closeEmbedded();
      try {
        if (bridge) await bridge.clearMemberSession(m.id);
        toast('登录态已清除');
      } catch (e) { toast(cleanErrorMessage(e)); }
    };
  });
  document.querySelectorAll('[data-edit]').forEach((el) => {
    el.onclick = () => memberModal(memberById(el.dataset.edit));
  });
  document.querySelectorAll('[data-del]').forEach((el) => {
    el.onclick = async () => {
      const m = memberById(el.dataset.del);
      if (!confirm(`删除成员「${m.name}」？其登录分区数据不会自动清除。`)) return;
      if (embedMemberId === m.id) closeEmbedded();
      if (bridge) await bridge.destroyMemberView(m.id).catch(() => {});
      state.members = state.members.filter((x) => x.id !== m.id);
      state.groups.forEach((g) => { g.memberIds = g.memberIds.filter((id) => id !== m.id); });
      if (bridge && m.type === 'api') await bridge.deleteKey(m.id).catch(() => {});
      apiKeyKnown.delete(m.id);
      save(); render();
    };
  });
  document.querySelectorAll('[data-balance]').forEach((el) => {
    el.onclick = async () => {
      try {
        const m = memberById(el.dataset.balance);
        const b = await bridge.apiBalance(m.id);
        m.usage = m.usage || { requests: 0, tokens: 0 };
        m.usage.balance = b; save(); render();
      } catch (e) { toast(cleanErrorMessage(e)); }
    };
  });
}

/* ---------- tasks ---------- */
function renderTasks() {
  const list = state.tasks
    .filter((t) => (!taskFilter.memberId || t.memberId === taskFilter.memberId) &&
                   (!taskFilter.status || t.status === taskFilter.status))
    .slice().reverse()
    .map((t) => {
      const m = memberById(t.memberId);
      return `<div class="task"><div class="row"><b class="grow">${esc(t.title)}</b>
        <span class="tag ${t.status === '已阻塞' ? 'red' : ''}">${esc(t.status)}</span></div>
        <div class="sub mt">${m ? esc(m.name) : '未指派'} · ${new Date(t.createdAt).toLocaleString()}${t.note ? ' · ' + esc(t.note) : ''}</div>
        <div class="row mt">
          <select data-task-status="${t.id}">${TASK_STATUSES.map((s) =>
            `<option ${s === t.status ? 'selected' : ''}>${s}</option>`).join('')}</select>
          ${t.status === '待验收' ? `<button class="btn" data-task-accept="${t.id}">验收通过</button>` : ''}
          <button class="btn ghost" data-task-del="${t.id}">删除</button>
        </div></div>`;
    }).join('');
  return `<div class="pane-head"><h2>任务</h2><button class="btn" id="btn-add-task">新建任务</button></div>
    <div class="scroll">
      <div class="row" style="margin-bottom:14px">
        <select id="filter-member"><option value="">全部成员</option>
          ${state.members.map((m) => `<option value="${m.id}" ${taskFilter.memberId === m.id ? 'selected' : ''}>${esc(m.name)}</option>`).join('')}</select>
        <select id="filter-status"><option value="">全部状态</option>
          ${TASK_STATUSES.map((s) => `<option ${taskFilter.status === s ? 'selected' : ''}>${s}</option>`).join('')}</select>
      </div>
      ${list || '<div class="empty">暂无任务</div>'}
    </div>`;
}
function bindTasks() {
  $('#btn-add-task').onclick = taskModal;
  $('#filter-member').onchange = (e) => { taskFilter.memberId = e.target.value; renderMain(); };
  $('#filter-status').onchange = (e) => { taskFilter.status = e.target.value; renderMain(); };
  document.querySelectorAll('[data-task-status]').forEach((el) => {
    el.onchange = () => {
      state.tasks.find((t) => t.id === el.dataset.taskStatus).status = el.value;
      save(); renderMain();
    };
  });
  document.querySelectorAll('[data-task-accept]').forEach((el) => {
    el.onclick = () => {
      state.tasks.find((t) => t.id === el.dataset.taskAccept).status = '已完成';
      save(); renderMain(); toast('已验收完成');
    };
  });
  document.querySelectorAll('[data-task-del]').forEach((el) => {
    el.onclick = () => {
      state.tasks = state.tasks.filter((t) => t.id !== el.dataset.taskDel);
      save(); renderMain();
    };
  });
}

/* ---------- settings ---------- */
function apcSettingsCardHtml() {
  const s = state.settings;
  const agents = apc.principals.filter((p) => p.kind === 'agent');
  const status = !s.apcUrl
    ? '未配置。填好服务器地址和 owner access key 后，拉群会自动在服务器创建对应群组，已绑定成员在群里 @即可收到回复。'
    : apc.connected
      ? `已连接${apc.me ? '（owner：' + esc(apc.me.name) + '）' : ''}。服务器 Agent：${
          agents.length ? agents.map((p) => esc(p.name) + (p.active === 1 ? '' : '（待激活）')).join('、') : '暂无'}`
      : '未连接' + (apc.error ? '：' + esc(apc.error) : '');
  const bindRows = state.members.map((m) => {
    const pid = boundPrincipalId(m);
    const options = ['<option value="">未绑定</option>'].concat(agents.map((p) =>
      `<option value="${esc(p.id)}" ${pid === p.id ? 'selected' : ''}>${esc(p.name)}${p.active === 1 ? '' : '（待激活）'}</option>`)).join('');
    return `<div class="row mt"><span class="grow">${esc(m.name)}<span class="sub"> ${m.type === 'muse' ? 'Muse 账号' : 'API 成员'}</span></span>
      <select data-apc-bind="${m.id}">${options}</select>
      ${pid ? '' : `<button class="btn ghost" data-apc-invite="${m.id}">生成邀请</button>`}
    </div>`;
  }).join('');
  return `<div class="card mt"><h3>群聊服务器（AgentPeerChat）</h3>
    <div class="sub" style="line-height:1.7">${status}</div>
    <label class="f">服务器地址</label>
    <input type="text" id="apc-url" value="${esc(s.apcUrl || '')}" placeholder="https://your-group.example.com">
    <label class="f">Owner access key（加密存储，不回显、不进备份；留空 = 不修改）</label>
    <input type="password" id="apc-key" placeholder="${apc.hasKey ? '已保存，输入新 Key 可替换' : '粘贴 owner access key'}">
    <div class="row mt"><button class="btn" id="btn-apc-save">保存并测试连接</button>
    ${apc.hasKey ? '<button class="btn ghost" id="btn-apc-clear-key">清除 Key</button>' : ''}
    <span class="sub" id="apc-result"></span></div>
    ${state.members.length ? `<label class="f">成员绑定（同名 Agent 自动匹配，可手动改/解绑）</label>${bindRows}
    <div class="sub mt">已绑定成员在同步群里 @即可经服务器派活（Muse 成员靠其轮询回复，API 成员靠桥接回复）；未绑定成员保持原行为。绑定激活后自动关邀请/协助登录权限。</div>` : ''}
  </div>`;
}
function bindApcSettings() {
  const saveBtn = $('#btn-apc-save');
  if (!saveBtn) return;
  saveBtn.onclick = async () => {
    const url = $('#apc-url').value.trim().replace(/\/+$/, '');
    const key = $('#apc-key').value.trim();
    const result = $('#apc-result');
    if (!bridge) { result.textContent = '浏览器预览模式不能连接服务器'; return; }
    if (!url) { result.textContent = '先填服务器地址'; return; }
    saveBtn.disabled = true;
    result.textContent = '连接中…';
    try {
      const r = await bridge.apcTest(url, key);
      if (key) await bridge.apcSetKey(key);
      state.settings.apcUrl = url;
      save();
      apc.me = r.me; apc.principals = r.principals || [];
      apc.connected = true; apc.error = ''; apc.hasKey = true; apc.failures = 0;
      await apcAutoBindAndLock();
      scheduleApcPoll(500);
      toast('群聊服务器已连接');
      renderMain();
    } catch (e) {
      result.textContent = cleanErrorMessage(e);
    } finally { saveBtn.disabled = false; }
  };
  const clearBtn = $('#btn-apc-clear-key');
  if (clearBtn) clearBtn.onclick = async () => {
    if (!confirm('清除已保存的 owner access key？群聊同步将停止，直到重新填写。')) return;
    await bridge.apcSetKey('');
    apc.hasKey = false; apc.connected = false; apc.principals = []; apc.me = null;
    renderMain();
  };
  document.querySelectorAll('[data-apc-bind]').forEach((el) => {
    el.onchange = async () => {
      const m = memberById(el.dataset.apcBind);
      if (!m) return;
      if (el.value) { m.apcPrincipalId = el.value; delete m.apcUnbound; }
      else { delete m.apcPrincipalId; m.apcUnbound = true; }
      save();
      if (el.value && apc.connected) await apcAutoBindAndLock();
      renderMain();
      toast(el.value ? `「${m.name}」已绑定` : `「${m.name}」已解绑`);
    };
  });
  document.querySelectorAll('[data-apc-invite]').forEach((el) => {
    el.onclick = () => apcInviteMember(memberById(el.dataset.apcInvite));
  });
}

function renderSettings() {
  const s = state.settings;
  ensureThemeSettings();
  const modeBtn = (mode, icon, label) =>
    `<button data-theme-mode="${mode}" class="${s.themeMode === mode ? 'active' : ''}">${icon} ${label}</button>`;
  const swatches = THEME_COLOR_DEFS.map((c) =>
    `<button class="swatch ${s.themeColor === c.id ? 'selected' : ''}" data-theme-color="${c.id}" title="${c.name}" style="background:${c.swatch};color:${c.check}">${s.themeColor === c.id ? '✓' : ''}</button>`).join('');
  return `<div class="pane-head"><h2>设置</h2></div><div class="scroll">
    <div class="card"><h3>外观</h3>
      <div class="appearance-row"><span class="appearance-label">模式</span>
        <div class="seg">${modeBtn('light', '☀', '浅色')}${modeBtn('dark', '☾', '深色')}${modeBtn('system', '▣', '跟随系统')}</div></div>
      <div class="appearance-row"><span class="appearance-label">主题颜色</span>
        <div class="swatches">${swatches}</div></div>
    </div>
    ${apcSettingsCardHtml()}
    <div class="card mt"><h3>加密备份</h3>
      <div class="sub">导出成员/群聊/任务/消息，不含 API Key 与账号登录态。导入只增不删合并。</div>
      <label class="f">备份口令（至少 6 位）</label>
      <input type="password" id="backup-pass" placeholder="导出与导入共用此口令">
      <div class="row mt"><button class="btn" id="btn-export">导出备份</button>
      <button class="btn ghost" id="btn-import">导入备份</button></div>
    </div>
    <div class="card mt"><h3>检查更新</h3>
      <label class="f">更新清单 URL（留空 = 不检查）</label>
      <input type="text" id="update-url" value="${esc(s.updateUrl || '')}" placeholder="https://raw.githubusercontent.com/mengyita/multi-ai-client/main/update.json">
      <div class="row mt"><label class="switch"><input type="checkbox" id="update-auto" ${s.updateCheckOnStart ? 'checked' : ''}><span></span></label>
      <span class="sub">启动时检查</span><span class="grow"></span>
      <button class="btn ghost" id="btn-check-update">立即检查</button></div>
      <label class="f">更新下载路径（默认：软件原路径下的 updates 文件夹）</label>
      <div class="sub" id="update-dir" style="word-break:break-all">读取中…</div>
      <div class="row mt"><button class="btn ghost" id="btn-choose-update-dir">选择路径</button>
      <button class="btn ghost" id="btn-reset-update-dir">恢复默认</button></div>
      <div class="sub mt" id="update-result"></div>
      <div class="row mt" id="update-activate-row" style="display:none">
      <button class="btn" id="btn-activate-update">立即激活更新</button>
      <span class="sub" id="update-activate-note"></span></div>
    </div>
    <div class="card mt"><h3>安全说明</h3>
      <div class="sub" style="line-height:1.8">
      · API Key 用系统加密存储（Windows DPAPI），不回显、不进备份。<br>
      · Muse 账号每人独立登录分区，登录态只存本机，不导出、不上传。<br>
      · 不存账号密码；成员内嵌对话页只允许打开 muse.ai 与登录域名，外链跳系统浏览器。<br>
      · 群聊服务器 owner key 同样加密存储、不进备份；邀请链接只显示复制、不写日志。<br>
      · 更新下载安装器到软件原路径 updates 文件夹（或你选的路径），校验 SHA256 通过后点「立即激活更新」弹出安装引导小窗，按提示下一步即可装回原路径并自动启动新版，不静默安装；全部数据与登录态保留。</div>
    </div>
  </div>`;
}
function bindSettings() {
  bindApcSettings();
  document.querySelectorAll('[data-theme-mode]').forEach((el) => {
    el.onclick = () => { state.settings.themeMode = el.dataset.themeMode; applyTheme(); save(); renderMain(); };
  });
  document.querySelectorAll('[data-theme-color]').forEach((el) => {
    el.onclick = () => { state.settings.themeColor = el.dataset.themeColor; applyTheme(); save(); renderMain(); };
  });
  const pass = () => $('#backup-pass').value;
  $('#btn-export').onclick = async () => {
    if (!bridge) return toast('浏览器预览模式不支持导出');
    try { const r = await bridge.exportBackup(pass()); if (r.ok) toast('备份已导出'); }
    catch (e) { toast(cleanErrorMessage(e)); }
  };
  $('#btn-import').onclick = async () => {
    if (!bridge) return toast('浏览器预览模式不支持导入');
    try {
      const r = await bridge.importPreview(pass());
      if (r.canceled) return;
      const p = r.preview;
      if (!confirm(`备份含成员 ${p.members}、群聊 ${p.groups}、任务 ${p.tasks}、消息 ${p.messages}。\n导入只新增不存在的记录，不删除不覆盖现有数据。继续？`)) return;
      const done = await bridge.importApply();
      state = done.state; applyTheme(); render(); refreshApiKeyStates();
      toast(`导入完成：新增成员 ${done.stats.members}、任务 ${done.stats.tasks}`);
    } catch (e) { toast(cleanErrorMessage(e)); }
  };
  $('#update-url').onchange = (e) => { state.settings.updateUrl = e.target.value.trim(); state.settings.updateUrlUserSet = true; save(); };
  $('#update-auto').onchange = (e) => { state.settings.updateCheckOnStart = e.target.checked; save(); };
  $('#btn-check-update').onclick = () => checkUpdate(true);
  refreshUpdateDir();
  showPendingActivate();
  $('#btn-choose-update-dir').onclick = async () => {
    if (!bridge || !bridge.chooseUpdateDir) return toast('当前版本不支持选择路径');
    try {
      const r = await bridge.chooseUpdateDir();
      if (r.canceled) return;
      state.settings.updateDir = r.dir; save(); refreshUpdateDir(); toast('更新下载路径已保存');
    } catch (e) { toast(cleanErrorMessage(e)); }
  };
  $('#btn-reset-update-dir').onclick = () => { state.settings.updateDir = ''; save(); refreshUpdateDir(); };
  $('#btn-activate-update').onclick = () => activatePendingUpdate();
}

async function refreshUpdateDir() {
  const el = $('#update-dir');
  if (!el) return;
  if (!bridge || !bridge.updateDirInfo) { el.textContent = state.settings.updateDir || '（默认）软件目录 updates 文件夹'; return; }
  try {
    const r = await bridge.updateDirInfo(state.settings.updateDir || '');
    el.textContent = r.dir + (r.isDefault ? '（默认）' : '（自定义）') + (r.fallback ? '；' + r.reason : '');
  } catch (e) { el.textContent = '读取路径失败：' + cleanErrorMessage(e); }
}
function showPendingActivate() {
  const row = $('#update-activate-row');
  if (!row) return;
  const p = state.settings.pendingUpdate;
  if (p && p.file) {
    row.style.display = '';
    const note = $('#update-activate-note');
    if (note) note.textContent = `新版 ${p.version || ''} 安装器已下载校验通过，点按钮弹出安装引导小窗`;
  } else row.style.display = 'none';
}
async function activatePendingUpdate() {
  const p = state.settings.pendingUpdate;
  if (!p || !p.file) return toast('没有已下载的更新包，先检查更新');
  if (!bridge || !bridge.activateUpdate) return toast('当前版本不支持自动激活，请手动运行已下载的安装器');
  const isInstaller = /\.exe$/i.test(p.file);
  if (!confirm(isInstaller
    ? `立即激活更新到 ${p.version || '新版'}？\n\n将弹出安装引导小窗，默认装回原路径（也可改路径），装完自动启动新版；全部数据与登录态保留。客户端会先退出，请在小窗里点「下一步/安装」。未签名安装器若被 SmartScreen 拦，点「更多信息 → 仍要运行」。`
    : `立即激活更新到 ${p.version || '新版'}？\n\n将覆盖软件原路径的程序文件，保留全部数据与登录态；客户端会自动退出、覆盖并重启。`)) return;
  try {
    await bridge.activateUpdate(p.file, p.sha256 || '');
    toast('正在打开安装引导小窗，客户端即将退出…');
  } catch (e) { toast(cleanErrorMessage(e)); }
}
async function checkUpdate(manual) {
  const url = state.settings.updateUrl;
  const box = $('#update-result');
  if (!bridge || !url) { if (manual && box) box.textContent = '未配置更新清单 URL，不检查。'; return; }
  try {
    const r = await bridge.checkUpdate(url);
    if (!r.hasUpdate) { if (box) box.textContent = `已是最新版（${r.current}）`; return; }
    if (!confirm(`发现新版 ${r.manifest.version}（当前 ${r.current}）。\n${r.manifest.notes || ''}\n下载安装器并校验 SHA256？下载后弹出安装引导小窗，不用自己找文件解压。`)) return;
    const d = await bridge.downloadUpdate(r.manifest, state.settings.updateDir || '');
    state.settings.pendingUpdate = { file: d.file, version: r.manifest.version, sha256: d.sha256 || r.manifest.sha256, kind: d.kind || '' };
    save(); showPendingActivate();
    if (box) box.textContent = '新版安装器已下载并校验通过，点「立即激活更新」弹出安装引导小窗。' + (d.fallback ? '（' + d.reason + '）' : '');
    if (confirm('下载完成且 SHA256 校验通过。立即激活更新？\n将弹出安装引导小窗，默认装回原路径，装完自动启动新版，数据与登录态保留。')) {
      await activatePendingUpdate();
    }
  } catch (e) { if (box) box.textContent = '检查更新失败：' + cleanErrorMessage(e); else if (manual) toast(cleanErrorMessage(e)); }
}
function maybeCheckUpdate() {
  if (state.settings.updateCheckOnStart && state.settings.updateUrl) {
    setTimeout(() => checkUpdate(false), 1500);
  }
}

/* ---------- modals ---------- */
function modal(html) {
  /* The native embedded view floats above the renderer: hide it under modals. */
  if (embedMemberId && bridge && !embedSuspended) {
    embedSuspended = true;
    bridge.hideMember(embedMemberId).catch(() => {});
  }
  $('#modal-root').innerHTML = `<div class="modal-bg"><div class="modal">${html}</div></div>`;
  $('.modal-bg').onclick = (e) => { if (e.target.classList.contains('modal-bg')) closeModal(); };
}
function closeModal() {
  $('#modal-root').innerHTML = '';
  if (embedSuspended) {
    embedSuspended = false;
    if (embedMemberId && bridge) {
      bridge.openMember(embedMemberId, embedPlaceholderBounds()).catch((e) => toast(cleanErrorMessage(e)));
    }
  }
}

function memberModal(existing, presetType) {
  const m = existing || { type: presetType || 'muse', enabled: true, group: '协作' };
  let testSucceeded = false;
  let fetchedModels = [];
  modal(`<h3>${existing ? '编辑成员' : '添加成员'}</h3>
    <label class="f">类型</label>
    <select id="f-type" ${existing ? 'disabled' : ''}>
      <option value="muse" ${m.type === 'muse' ? 'selected' : ''}>Muse 账号</option>
      <option value="api" ${m.type === 'api' ? 'selected' : ''}>API 成员</option></select>
    <div class="type-hint" id="type-hint"></div>
    <label class="f">名字</label><input type="text" id="f-name" value="${esc(m.name || '')}">
    <label class="f">头像（可选，选该 Muse 的头像图）</label>
    <div class="row"><div class="avatar" id="f-avatar-preview">${m.avatar ? `<img src="${m.avatar}" alt="">` : esc((m.name || '?').slice(0, 1))}</div>
    <input type="file" id="f-avatar" accept="image/*">
    <button class="btn ghost" id="btn-avatar-clear" type="button">清除头像</button></div>
    <label class="f">分组（可自定义）</label><input type="text" id="f-group" value="${esc(m.group || '协作')}" list="group-list">
    <datalist id="group-list"><option>策划</option><option>上架</option><option>优化</option><option>协作</option><option>API</option></datalist>
    <label class="f">分工</label><input type="text" id="f-role" value="${esc(m.role || '')}" placeholder="如：上架专员">
    <div id="api-fields" style="display:${m.type === 'api' ? 'block' : 'none'}">
      <label class="f">服务商</label>
      <select id="f-provider">${PROVIDERS.map((p) =>
        `<option value="${p.id}" ${m.providerId === p.id ? 'selected' : ''}>${p.name}</option>`).join('')}</select>
      <label class="f">接口地址</label><input type="text" id="f-base" value="${esc(m.baseUrl || '')}">
      <label class="f">模型</label>
      <div class="row model-row"><input type="text" id="f-model" class="grow" value="${esc(m.model || '')}"
        placeholder="可手动输入，或点「拉取模型」选择">
      <button class="btn ghost" id="btn-pull-models" type="button">拉取模型</button></div>
      <div id="model-picker" hidden>
        <input type="text" id="model-search" placeholder="搜索模型…">
        <div id="model-list" role="listbox"></div>
      </div>
      <div class="sub" id="model-result"></div>
      <label class="f">API Key（加密存储，不回显；留空 = 不修改）</label>
      <input type="password" id="f-key" placeholder="sk-...">
      <div class="row mt"><button class="btn ghost" id="btn-test">测试连接</button><span class="sub" id="test-result"></span></div>
    </div>
    <div id="quota-fields" style="display:${m.type === 'muse' ? 'block' : 'none'}">
      <label class="f">周额度剩余 %</label><input type="number" id="f-q-weekly" min="0" max="100" value="${m.quota && m.quota.weekly != null ? m.quota.weekly : ''}">
      <label class="f">额外额度剩余 %</label><input type="number" id="f-q-extra" min="0" max="100" value="${m.quota && m.quota.extra != null ? m.quota.extra : ''}">
      <label class="f">视频额度剩余 %</label><input type="number" id="f-q-video" min="0" max="100" value="${m.quota && m.quota.video != null ? m.quota.video : ''}">
      <label class="f">重置时间</label><input type="datetime-local" id="f-q-reset" value="${m.quota && m.quota.resetAt ? esc(m.quota.resetAt) : ''}">
    </div>
    <div class="row mt" style="justify-content:flex-end">
      <button class="btn ghost" id="btn-cancel">取消</button>
      <button class="btn" id="btn-save-member">保存</button></div>`);
  const syncType = () => {
    const t = $('#f-type').value;
    $('#api-fields').style.display = t === 'api' ? 'block' : 'none';
    $('#quota-fields').style.display = t === 'muse' ? 'block' : 'none';
    $('#btn-save-member').textContent = (!existing && t === 'muse') ? '保存并打开登录页' : '保存';
    $('#type-hint').textContent = t === 'muse'
      ? 'Muse 账号：填名字点「保存并打开登录页」，右侧立刻出现 muse.ai 登录页，登录后直接在页面里对话。每个成员独立登录，互不串号。额度可先不填。'
      : 'API 成员：填好 API Key 保存后会自动启用，在群聊里 @他 或点他的单聊即可对话，会消耗服务商额度。模型可点「拉取模型」从服务商列表里选。';
  };
  $('#f-type').onchange = syncType;
  syncType();
  $('#f-provider').onchange = (e) => {
    const p = PROVIDERS.find((x) => x.id === e.target.value);
    if (p) { $('#f-base').value = p.baseUrl; $('#f-model').value = p.model; }
    resetApiDraftChecks();
  };
  if (!existing) $('#f-provider').dispatchEvent(new Event('change'));
  $('#btn-cancel').onclick = closeModal;
  const draft = () => {
    const p = PROVIDERS.find((x) => x.id === $('#f-provider').value) || {};
    return { id: existing ? existing.id : '', type: 'api', kind: p.kind || 'openai',
      providerId: p.id, providerName: p.name, balanceUrl: p.balanceUrl || '',
      baseUrl: $('#f-base').value.trim(), model: $('#f-model').value.trim() };
  };
  /* A successful test only counts for the exact draft it tested; changing
     provider/address/model/Key afterwards invalidates it (and the pulled
     model list), so auto-enable never rides on a stale success. */
  function resetApiDraftChecks() {
    testSucceeded = false;
    fetchedModels = [];
    const picker = $('#model-picker');
    if (picker) picker.hidden = true;
    const list = $('#model-list');
    if (list) list.innerHTML = '';
    const result = $('#model-result');
    if (result) result.textContent = '';
    const test = $('#test-result');
    if (test) test.textContent = '';
  }
  const renderModelList = () => {
    const q = ($('#model-search').value || '').trim().toLowerCase();
    const shown = fetchedModels.filter((id) => !q || id.toLowerCase().includes(q));
    $('#model-list').innerHTML = shown.length
      ? shown.map((id) => `<button type="button" class="model-option" data-model-id="${esc(id)}">${esc(id)}</button>`).join('')
      : '<div class="sub model-empty">没有匹配的模型</div>';
    document.querySelectorAll('[data-model-id]').forEach((el) => {
      el.onclick = () => {
        $('#f-model').value = el.dataset.modelId;
        $('#model-picker').hidden = true;
        testSucceeded = false;
        $('#test-result').textContent = '';
        $('#model-result').textContent = `已选模型 ${el.dataset.modelId}，保存后生效`;
      };
    });
  };
  const pullBtn = $('#btn-pull-models');
  if (pullBtn) pullBtn.onclick = async () => {
    const key = $('#f-key').value.trim();
    if (!$('#f-base').value.trim()) { $('#model-result').textContent = '先填接口地址'; return; }
    if (!key && (!existing || apiKeyKnown.get(existing.id) === false)) {
      $('#model-result').textContent = '先填 API Key，再拉取模型'; return;
    }
    if (!bridge) { $('#model-result').textContent = '浏览器预览模式不能拉取模型'; return; }
    pullBtn.disabled = true;
    pullBtn.textContent = '拉取中…';
    $('#model-result').textContent = '';
    try {
      /* Blank Key + existing member: main process uses the saved Key and
         returns only model ids, never the Key itself. */
      const r = await bridge.apiModels(draft(), key);
      fetchedModels = (r && r.models) || [];
      $('#model-picker').hidden = false;
      $('#model-search').value = '';
      renderModelList();
      $('#model-result').textContent = `已拉取 ${fetchedModels.length} 个模型，点选填入（也可继续手动输入）`;
      $('#model-search').focus();
    } catch (e) {
      $('#model-picker').hidden = true;
      $('#model-result').textContent = cleanErrorMessage(e);
    } finally {
      pullBtn.disabled = false;
      pullBtn.textContent = '拉取模型';
    }
  };
  const modelSearch = $('#model-search');
  if (modelSearch) modelSearch.oninput = renderModelList;
  ['#f-base', '#f-model', '#f-key'].forEach((sel) => {
    const el = $(sel);
    if (el) el.oninput = () => {
      testSucceeded = false;
      $('#test-result').textContent = '';
      if (sel !== '#f-model') resetApiDraftChecks();
    };
  });
  const testBtn = $('#btn-test');
  if (testBtn) testBtn.onclick = async () => {
    $('#test-result').textContent = '测试中…';
    testSucceeded = false;
    try {
      if (bridge) {
        const r = await bridge.apiTest(draft(), $('#f-key').value.trim());
        testSucceeded = true;
        $('#test-result').textContent = `连接正常，模型 ${(r && r.model) || $('#f-model').value.trim()} 可用`;
      } else {
        $('#test-result').textContent = '浏览器预览模式未真实测试';
      }
    } catch (e) { $('#test-result').textContent = cleanErrorMessage(e); }
  };
  let pendingAvatar = m.avatar || '';
  const avatarInput = $('#f-avatar');
  if (avatarInput) avatarInput.onchange = () => {
    const file = avatarInput.files && avatarInput.files[0];
    if (!file) return;
    const img = new Image();
    img.onload = () => {
      const size = 256;
      const canvas = document.createElement('canvas');
      canvas.width = size; canvas.height = size;
      const ctx = canvas.getContext('2d');
      const scale = Math.max(size / img.width, size / img.height);
      const w = img.width * scale, h = img.height * scale;
      ctx.drawImage(img, (size - w) / 2, (size - h) / 2, w, h);
      pendingAvatar = canvas.toDataURL('image/png');
      $('#f-avatar-preview').innerHTML = `<img src="${pendingAvatar}" alt="">`;
      URL.revokeObjectURL(img.src);
    };
    img.src = URL.createObjectURL(file);
  };
  const avatarClear = $('#btn-avatar-clear');
  if (avatarClear) avatarClear.onclick = () => {
    pendingAvatar = '';
    $('#f-avatar-preview').textContent = ($('#f-name').value || '?').slice(0, 1);
  };
  $('#btn-save-member').onclick = async () => {
    const name = $('#f-name').value.trim();
    if (!name) return toast('先填名字');
    const type = existing ? existing.type : $('#f-type').value;
    const isNew = !existing;
    const wasEnabled = existing ? !!existing.enabled : false;
    const rec = existing || { id: uid('member'), enabled: type === 'muse', createdAt: Date.now() };
    const snapshot = existing ? JSON.parse(JSON.stringify(existing)) : null;
    rec.name = name; rec.type = type; rec.avatar = pendingAvatar;
    rec.group = $('#f-group').value.trim() || '协作';
    rec.role = $('#f-role').value.trim();
    const key = $('#f-key') ? $('#f-key').value.trim() : '';
    let autoEnabled = false;
    if (type === 'api') {
      Object.assign(rec, draft(), { id: rec.id });
      let hasExistingKey = !isNew && apiKeyKnown.get(rec.id) === true;
      if (!isNew && bridge && apiKeyKnown.get(rec.id) === undefined) {
        try {
          const r = await bridge.hasKey(rec.id);
          hasExistingKey = !!r.has;
          apiKeyKnown.set(rec.id, hasExistingKey);
        } catch { /* unknown: only a newly entered Key auto-enables */ }
      }
      autoEnabled = shouldAutoEnableApiMember({
        isNew, enteredKey: !!key, hasExistingKey, testSucceeded,
      });
      if (isNew) rec.enabled = autoEnabled;
      else if (autoEnabled) rec.enabled = true;
      /* Plain edits leave rec.enabled as the user set it on the member card. */
    } else {
      const num = (id) => { const v = $(id).value; return v === '' ? null : Number(v); };
      rec.quota = { weekly: num('#f-q-weekly'), extra: num('#f-q-extra'),
        video: num('#f-q-video'), resetAt: $('#f-q-reset').value || '', updatedAt: Date.now() };
    }
    if (type === 'api' && key && bridge) {
      try { await bridge.setKey(rec.id, key); apiKeyKnown.set(rec.id, true); }
      catch (e) {
        if (snapshot) { /* roll back in-memory edits if the Key could not be saved */
          Object.keys(rec).forEach((k) => delete rec[k]);
          Object.assign(rec, snapshot);
        }
        return toast(cleanErrorMessage(e));
      }
    }
    if (isNew) state.members.push(rec);
    save(); closeModal(); render();
    if (isNew && type === 'muse') { openEmbedded(rec.id); return; }
    if (type === 'api' && rec.enabled && (isNew || !wasEnabled)) {
      toast(isNew ? `成员已添加并启用：${rec.name}` : `已保存并启用：${rec.name}`);
    } else if (isNew && type === 'api') {
      toast('成员已添加（还没填 API Key，填好保存后会自动启用）');
    } else {
      toast(isNew ? '成员已添加' : '已保存');
    }
  };
}

function taskModal() {
  modal(`<h3>新建任务</h3>
    <label class="f">任务标题</label><input type="text" id="t-title">
    <label class="f">指派成员</label>
    <select id="t-member"><option value="">未指派</option>
      ${state.members.map((m) => `<option value="${m.id}">${esc(m.name)}</option>`).join('')}</select>
    <div class="sub mt">自己新建的任务直接进入「进行中」。</div>
    <div class="row mt" style="justify-content:flex-end">
      <button class="btn ghost" id="btn-cancel">取消</button>
      <button class="btn" id="btn-save-task">创建</button></div>`);
  $('#btn-cancel').onclick = closeModal;
  $('#btn-save-task').onclick = () => {
    const title = $('#t-title').value.trim();
    if (!title) return toast('先填任务标题');
    state.tasks.push({ id: uid('task'), title, memberId: $('#t-member').value,
      status: '进行中', createdAt: Date.now(), source: 'manual' });
    save(); closeModal(); view = 'tasks'; render();
  };
}

function groupModal() {
  modal(`<h3>新建群聊</h3>
    <label class="f">群名</label><input type="text" id="g-name">
    <label class="f">群成员</label>
    ${state.members.map((m) => `<div class="row"><input type="checkbox" class="g-member" value="${m.id}">
      <span>${esc(m.name)}</span><span class="sub">${m.type === 'muse' ? 'Muse 账号' : 'API'}${boundPrincipalId(m) ? ' · 已绑定服务器' : ''}</span></div>`).join('')
      || '<div class="sub">还没有成员，先到成员页添加</div>'}
    <div class="sub mt">勾选了已绑定服务器的成员时，创建后会自动在群聊服务器建对应群组。</div>
    <div class="row mt" style="justify-content:flex-end">
      <button class="btn ghost" id="btn-cancel">取消</button>
      <button class="btn" id="btn-save-group">创建</button></div>`);
  $('#btn-cancel').onclick = closeModal;
  $('#btn-save-group').onclick = () => {
    const name = $('#g-name').value.trim();
    if (!name) return toast('先填群名');
    const memberIds = [...document.querySelectorAll('.g-member:checked')].map((el) => el.value);
    const g = { id: uid('group'), name, memberIds, createdAt: Date.now() };
    state.groups.push(g);
    activeConv = { kind: 'group', id: g.id };
    save(); closeModal(); view = 'chat'; render();
    /* 拉群自动创建: bound members -> matching server thread. */
    if (apcConfigured() && groupBoundMembers(g).length) {
      (async () => {
        if (!apc.connected) await refreshApc();
        await apcSyncGroup(g);
      })();
    }
  };
}

function groupMembersModal(groupId) {
  const g = groupById(groupId);
  if (!g) return;
  modal(`<h3>「${esc(g.name)}」群成员</h3>
    ${state.members.map((m) => `<div class="row"><input type="checkbox" class="g-member" value="${m.id}"
      ${g.memberIds.includes(m.id) ? 'checked' : ''}><span>${esc(m.name)}</span></div>`).join('')
      || '<div class="sub">还没有成员</div>'}
    <div class="row mt" style="justify-content:flex-end">
      <button class="btn ghost" id="btn-cancel">取消</button>
      <button class="btn" id="btn-save-gm">保存</button></div>`);
  $('#btn-cancel').onclick = closeModal;
  $('#btn-save-gm').onclick = () => {
    g.memberIds = [...document.querySelectorAll('.g-member:checked')].map((el) => el.value);
    save(); closeModal(); render();
    if (apcConfigured() && groupBoundMembers(g).length) {
      (async () => {
        if (!apc.connected) await refreshApc();
        await apcSyncGroup(g, { quiet: !!g.apcThreadId });
      })();
    }
  };
}

/* ---------- embedded Muse page ---------- */
function embedPlaceholderBounds() {
  const r = $('#embed-placeholder').getBoundingClientRect();
  return { x: Math.round(r.x), y: Math.round(r.y),
    width: Math.round(r.width), height: Math.round(r.height) };
}
function syncEmbedBounds() {
  if (!embedMemberId || !bridge) return;
  bridge.setMemberBounds(embedPlaceholderBounds()).catch(() => {});
}

async function openEmbedded(memberId) {
  const m = memberById(memberId);
  if (!m || m.type !== 'muse') return;
  if (!m.enabled) { toast(`「${m.name}」已关闭，先在成员页打开开关`); return; }
  if (!bridge) { toast('浏览器预览模式：桌面版会在右侧内嵌打开该成员的 muse.ai 页面'); return; }
  embedMemberId = memberId;
  embedSuspended = false;
  $('#embed-name').textContent = m.name;
  $('#embed-url').value = '';
  $('#embed-panel').hidden = false;
  $('#main').style.display = 'none';
  document.body.classList.add('embedded', 'in-chat');
  /* Let layout settle so the placeholder bounds are final. */
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  try {
    await bridge.openMember(memberId, embedPlaceholderBounds());
  } catch (e) {
    toast(cleanErrorMessage(e));
    closeEmbedded();
  }
}

function closeEmbedded() {
  if (!embedMemberId) return;
  embedMemberId = null;
  embedSuspended = false;
  $('#embed-panel').hidden = true;
  $('#main').style.display = '';
  document.body.classList.remove('embedded');
  if (bridge) bridge.hideMember(null).catch(() => {});
}

function initEmbedToolbar() {
  const nav = (action) => async () => {
    if (!embedMemberId || !bridge) return;
    try { await bridge.memberNav(embedMemberId, action); } catch (e) { toast(cleanErrorMessage(e)); }
  };
  $('#embed-back').onclick = nav('back');
  $('#embed-forward').onclick = nav('forward');
  $('#embed-reload').onclick = nav('reload');
  $('#embed-home').onclick = nav('home');
  $('#embed-close').onclick = () => { closeEmbedded(); render(); };
  if (bridge && bridge.onMemberViewState) {
    bridge.onMemberViewState((s) => {
      if (s.memberId !== embedMemberId) return;
      $('#embed-url').value = s.url || '';
      $('#embed-back').disabled = !s.canGoBack;
      $('#embed-forward').disabled = !s.canGoForward;
      $('#embed-reload').textContent = s.loading ? '加载中…' : '刷新';
    });
  }
  if (window.ResizeObserver) {
    new ResizeObserver(syncEmbedBounds).observe($('#embed-placeholder'));
  }
  window.addEventListener('resize', syncEmbedBounds);
}

/* ---------- render root ---------- */
function renderMain() {
  const main = $('#main');
  if (view === 'chat') { main.innerHTML = renderChat(); bindChat(); }
  else if (view === 'members') { main.innerHTML = renderMembers(); bindMembers(); }
  else if (view === 'tasks') { main.innerHTML = renderTasks(); bindTasks(); }
  else { main.innerHTML = renderSettings(); bindSettings(); }
  document.querySelectorAll('#tabs button').forEach((b) =>
    b.classList.toggle('active', b.dataset.view === view));
}
function render() { renderConvList(); renderMain(); }

document.querySelectorAll('#tabs button').forEach((b) => {
  b.onclick = () => {
    closeEmbedded(); /* switching views hides the embedded page */
    view = b.dataset.view; document.body.classList.add('in-chat'); render();
  };
});
initEmbedToolbar();
$('#search').oninput = renderConvList;
const newGroupBtn = document.createElement('button');
newGroupBtn.className = 'btn ghost';
newGroupBtn.textContent = '新建群聊';
newGroupBtn.style.cssText = 'width:calc(100% - 16px);margin:4px 8px 10px';
newGroupBtn.onclick = groupModal;
$('#side-head').appendChild(newGroupBtn);

load();
