'use strict';
/* Shared pure logic: no Electron imports, reusable by a future Capacitor shell. */
const crypto = require('node:crypto');

const PROVIDERS = [
  { id: 'gemini', name: 'Gemini', kind: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-3.8-flash' },
  { id: 'deepseek', name: 'DeepSeek', kind: 'openai', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-flash', balanceUrl: 'https://api.deepseek.com/user/balance' },
  { id: 'openai', name: 'OpenAI', kind: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-6-luna' },
  { id: 'claude', name: 'Claude', kind: 'openai', baseUrl: 'https://api.anthropic.com/v1', model: 'claude-sonnet-5-6' },
  { id: 'qwen', name: '通义千问', kind: 'openai', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' },
  { id: 'doubao', name: '豆包', kind: 'openai', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', model: '' },
  { id: 'custom', name: '自定义 OpenAI 兼容', kind: 'openai', baseUrl: '', model: '' },
];

const TASK_STATUSES = ['待批准', '进行中', '待验收', '已完成', '已阻塞', '已驳回'];
const DEFAULT_GROUPS = ['策划', '上架', '优化', '协作', 'API'];

function uid(prefix) {
  return (prefix || 'id') + '-' + Date.now().toString(36) + '-' + crypto.randomBytes(4).toString('hex');
}

function emptyState() {
  return {
    version: 1,
    members: [],
    groups: [{ id: 'group-work', name: '工作群', memberIds: [], createdAt: Date.now() }],
    messages: [],
    tasks: [],
    unread: {},
    settings: { updateUrl: 'https://raw.githubusercontent.com/mengyita/multi-ai-client/main/update.json', updateUrlUserSet: false, updateCheckOnStart: true, updateDir: '', pendingUpdate: null, themeMode: 'light', themeColor: 'violet', apcUrl: '' },
  };
}

const THEME_MODES = ['light', 'dark', 'system'];
const THEME_COLORS = ['mono', 'blue', 'sky', 'violet', 'pink', 'orange', 'green', 'brown', 'white'];
function sanitizeSettings(raw, base) {
  const s = { ...base, ...(raw && typeof raw === 'object' ? raw : {}) };
  /* Preset the public update manifest for unconfigured installs; a URL the
     user typed or cleared themselves (updateUrlUserSet) is never overridden. */
  if (!s.updateUrlUserSet && !s.updateUrl) s.updateUrl = base.updateUrl;
  if (!THEME_MODES.includes(s.themeMode)) s.themeMode = base.themeMode;
  if (!THEME_COLORS.includes(s.themeColor)) s.themeColor = base.themeColor;
  return s;
}

/* Known retired preset defaults on the providers' official endpoints.
   Migrate only those exact combinations; custom endpoints/models are untouched. */
const RETIRED_PROVIDER_MODELS = [
  { providerId: 'deepseek', baseUrl: 'https://api.deepseek.com/v1',
    models: { 'deepseek-chat': 'deepseek-flash', 'deepseek-reasoner': 'deepseek-flash' } },
  { providerId: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    models: { 'gemini-2.0-flash': 'gemini-3.8-flash' } },
  { providerId: 'claude', baseUrl: 'https://api.anthropic.com/v1',
    models: { 'claude-sonnet-4-5': 'claude-sonnet-5-6' } },
];
function migrateRetiredProviderModel(member) {
  if (!member || member.type !== 'api') return member;
  const baseUrl = String(member.baseUrl || '').replace(/\/+$/, '').toLowerCase();
  const rule = RETIRED_PROVIDER_MODELS.find((r) =>
    r.providerId === member.providerId && r.baseUrl === baseUrl && r.models[member.model]);
  return rule ? { ...member, model: rule.models[member.model] } : member;
}

/* Saving an API member auto-enables it only on an explicit key action:
   a newly entered Key, or a successful connection test with the saved Key.
   Editing other fields never overrides a switch the user turned off. */
function shouldAutoEnableApiMember(opts) {
  const o = opts || {};
  if (o.enteredKey) return true;
  return !o.isNew && !!o.hasExistingKey && !!o.testSucceeded;
}

function normalizeState(raw) {
  const base = emptyState();
  if (!raw || typeof raw !== 'object') return base;
  return {
    version: 1,
    members: Array.isArray(raw.members) ? raw.members.map(migrateRetiredProviderModel) : [],
    groups: Array.isArray(raw.groups) && raw.groups.length ? raw.groups : base.groups,
    messages: Array.isArray(raw.messages) ? raw.messages : [],
    tasks: Array.isArray(raw.tasks) ? raw.tasks : [],
    unread: raw.unread && typeof raw.unread === 'object' ? raw.unread : {},
    settings: sanitizeSettings(raw.settings, base.settings),
  };
}

/* Quota: percentages are REMAINING percent (100 = full). */
function quotaStatus(quota, now) {
  const t = now || Date.now();
  if (!quota || !quota.updatedAt) return { level: 'unknown', expired: false, low: false, min: null };
  const vals = ['weekly', 'extra', 'video']
    .map((k) => quota[k])
    .filter((v) => typeof v === 'number' && Number.isFinite(v));
  const min = vals.length ? Math.min(...vals) : null;
  const expired = t - quota.updatedAt > 24 * 3600 * 1000;
  const low = min !== null && min <= 15;
  return { level: low ? 'low' : expired ? 'expired' : 'ok', expired, low, min };
}

/* Mention parsing: left-to-right scan, longest name wins at each '@'
   (so @阿珍2 does not also match 阿珍). '@所有人' yields a special
   { mentionAll: true } marker; the caller expands it to enabled members. */
const MENTION_ALL = { id: '__mention_all__', name: '所有人', mentionAll: true };
function parseMentions(text, members) {
  const str = String(text || '');
  const candidates = [MENTION_ALL, ...(members || []).filter((m) => m && m.name)]
    .sort((a, b) => b.name.length - a.name.length);
  const hits = [];
  const seen = new Set();
  let i = 0;
  while (i < str.length) {
    if (str[i] !== '@') { i++; continue; }
    const hit = candidates.find((c) => str.startsWith('@' + c.name, i));
    if (!hit) { i++; continue; }
    const key = hit.mentionAll ? '__mention_all__' : (hit.id || hit.name);
    if (!seen.has(key)) { seen.add(key); hits.push(hit); }
    i += 1 + hit.name.length;
  }
  return hits;
}

/* ---------- multi-round group discussion (API members only) ----------
   Muse account members never auto-speak: no injection into muse.ai
   pages, no scraping replies back. Only enabled API members take turns. */
/* No round limit by design (Abe): the discussion keeps rotating until
   the user sends 停/停止 in the group or clicks 停止讨论. The status bar
   shows the running count; closing the app ends it naturally. */

/* Messages for one speaker's turn. Recent group history is labelled with
   who said what: other members and the user arrive as user turns, the
   speaker's own earlier lines as assistant turns, then a final prompt
   hands over the floor. System text frames the discussion and the role. */
function buildDiscussionMessages(opts) {
  const o = opts || {};
  const member = o.member || {};
  const participants = (o.participants || []).filter(Boolean);
  const nameOf = typeof o.nameOf === 'function' ? o.nameOf : (id) => id;
  const names = participants.map((p) => p.name).join('、');
  const system = `你正在参加一个群聊多轮讨论，参与者：${names || member.name}。` +
    `你是「${member.name}」，分工：${member.role || '协作'}。` +
    '认真回应其他成员刚才的观点，可以补充、反驳或推进结论，不要重复已经说过的话，' +
    '不要冒充其他成员发言。只输出你自己的发言，用中文，简洁有观点。';
  const history = (o.messages || [])
    .filter((m) => m && m.kind === 'text' && m.text)
    .slice(-30)
    .map((m) => {
      if (m.from === member.id) return { role: 'assistant', content: m.text };
      const who = m.from === 'me' ? '我' : (nameOf(m.from) || '成员');
      return { role: 'user', content: `【${who}】${m.text}` };
    });
  history.push({ role: 'user',
    content: `现在轮到你（${member.name}）发言，请接着上面的讨论说。` });
  return [{ role: 'system', content: system }, ...history];
}

/* Discussion orchestration, transport-agnostic for tests: speak(member,
   round) performs one call. Turns rotate through participants forever
   until shouldStop() (checked before each turn, so the in-flight turn
   finishes and is shown, then it stops). A failed turn is reported via
   onFailure and skipped; a member failing twice in a row leaves; when
   every participant has left, the discussion ends by itself. */
async function runDiscussion(opts) {
  const o = opts || {};
  const participants = (o.participants || []).filter(Boolean);
  const removed = new Set();
  const consecutiveFailures = new Map();
  const failures = [];
  let completed = 0;
  let stopped = false;
  let round = 0;
  while (participants.length && removed.size < participants.length) {
    round++;
    for (const member of participants) {
      if (removed.has(member.id)) continue;
      if (typeof o.shouldStop === 'function' && o.shouldStop()) { stopped = true; break; }
      try {
        await o.speak(member, round);
        completed++;
        consecutiveFailures.set(member.id, 0);
      } catch (e) {
        const n = (consecutiveFailures.get(member.id) || 0) + 1;
        consecutiveFailures.set(member.id, n);
        const leaves = n >= 2;
        if (leaves) removed.add(member.id);
        failures.push({ memberId: member.id, round,
          error: String((e && e.message) || e), removed: leaves });
        if (typeof o.onFailure === 'function') o.onFailure(member, e, leaves);
      }
    }
    if (stopped) break;
  }
  return { completed, stopped, failures, removedIds: [...removed],
    allFailed: participants.length > 0 && removed.size >= participants.length };
}


/* ---------- AgentPeerChat group-server binding (v2.4) ---------- */
/* A client member may bind to a server Agent identity (member.apcPrincipalId).
   Bound members are reached through the server thread; unbound members keep
   their old behavior (Muse = open page, API = local direct call). */
function boundPrincipalId(member) {
  return member && member.apcPrincipalId ? String(member.apcPrincipalId) : '';
}
/* Auto-match unbound members to active server Agents by exact name.
   Returns {memberId: principalId} for newly matched members only;
   never rebinds a member the user already bound or unbound manually
   (apcPrincipalId === '' with apcUnbound flag means hands off). */
function matchAgentBindings(members, principals) {
  const agents = (principals || []).filter((p) => p && p.kind === 'agent' && p.active === 1);
  const taken = new Set((members || []).map(boundPrincipalId).filter(Boolean));
  const out = {};
  for (const m of members || []) {
    if (!m || boundPrincipalId(m) || m.apcUnbound) continue;
    const hit = agents.find((p) => p.name === m.name && !taken.has(p.id));
    if (hit) { out[m.id] = hit.id; taken.add(hit.id); }
  }
  return out;
}
/* Principal ids to put in a server message's mentions: @named bound
   members, or every bound group member for @所有人. Empty = no mentions
   field at all (server then delivers to everyone). */
function apcMentionIds(text, groupMembers, activePrincipalIds) {
  const pool = (groupMembers || []).filter(Boolean);
  const hits = parseMentions(text, pool);
  const active = activePrincipalIds ? new Set(activePrincipalIds) : null;
  const ids = [];
  const add = (m) => {
    const pid = boundPrincipalId(m);
    if (pid && m.enabled && (!active || active.has(pid)) && !ids.includes(pid)) ids.push(pid);
  };
  if (hits.some((h) => h.mentionAll)) pool.forEach(add);
  else hits.forEach(add);
  return ids;
}
/* Bound + enabled group members: who goes into the server thread.
   When activePrincipalIds is given, only server-activated identities
   are included: the real server rejects the whole create/add call
   (400 invalid_recipient) if any participant is still pending
   pairing (active=0), so pending members must be left out and added
   after they activate. */
function apcThreadMemberIds(groupMembers, activePrincipalIds) {
  const active = activePrincipalIds ? new Set(activePrincipalIds) : null;
  const ids = [];
  for (const m of groupMembers || []) {
    const pid = boundPrincipalId(m);
    if (pid && m.enabled && (!active || active.has(pid)) && !ids.includes(pid)) ids.push(pid);
  }
  return ids;
}
/* Bound + enabled members whose server identity is not active yet. */
function apcPendingMembers(groupMembers, activePrincipalIds) {
  const active = new Set(activePrincipalIds || []);
  return (groupMembers || []).filter((m) => m && m.enabled &&
    boundPrincipalId(m) && !active.has(boundPrincipalId(m)));
}
/* How a group @ reaches one member:
   - 'server': bound + activated identity in a synced group; the server
     thread mention delivers it and the reply polls back. Never also
     call locally, or the member replies twice.
   - 'pending': bound Muse member whose identity is not activated yet;
     nobody can answer for her locally, so the UI explains and waits.
   - 'local': everything else, including bound-but-pending API members
     (no bridge deployed): they answer by local direct API call, same
     as in an unsynced group. */
function groupDispatchRoute(member, serverSynced, activePrincipalIds) {
  const pid = boundPrincipalId(member);
  if (!serverSynced || !pid) return 'local';
  const active = new Set(activePrincipalIds || []);
  if (active.has(pid)) return 'server';
  return member && member.type === 'muse' ? 'pending' : 'local';
}

function compareVersions(a, b) {
  const pa = String(a || '0').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = String(b || '0').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

const SECRET_KEYS = new Set(['apiKey', 'key', 'token', 'password', 'cookie', 'cookies', 'apcKey', 'ownerKey']);
function stripSecrets(value) {
  if (Array.isArray(value)) return value.map(stripSecrets);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SECRET_KEYS.has(k)) continue;
      out[k] = stripSecrets(v);
    }
    return out;
  }
  return value;
}

/* Encrypted backup: scrypt KDF + AES-256-GCM. Never contains API keys or login state. */
function encryptBackup(state, password) {
  if (!password || password.length < 6) throw new Error('备份口令至少 6 位');
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(password, salt, 32);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plain = Buffer.from(JSON.stringify(stripSecrets(normalizeState(state))), 'utf8');
  const data = Buffer.concat([cipher.update(plain), cipher.final()]);
  return JSON.stringify({
    magic: 'multi-ai-client-backup', version: 1,
    salt: salt.toString('base64'), iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64'),
  }, null, 2);
}

function decryptBackup(text, password) {
  const obj = JSON.parse(text);
  if (!obj || obj.magic !== 'multi-ai-client-backup') throw new Error('不是本客户端的备份文件');
  const key = crypto.scryptSync(password, Buffer.from(obj.salt, 'base64'), 32);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(obj.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(obj.tag, 'base64'));
  let plain;
  try {
    plain = Buffer.concat([decipher.update(Buffer.from(obj.data, 'base64')), decipher.final()]);
  } catch {
    throw new Error('口令不对或备份文件已损坏');
  }
  return normalizeState(JSON.parse(plain.toString('utf8')));
}

function backupPreview(incoming) {
  return {
    members: incoming.members.length,
    groups: incoming.groups.length,
    tasks: incoming.tasks.length,
    messages: incoming.messages.length,
  };
}

/* Merge-only import: add records whose id is new; never delete or overwrite existing. */
function mergeState(current, incoming) {
  const cur = normalizeState(current);
  const inc = normalizeState(incoming);
  const stats = { members: 0, groups: 0, tasks: 0, messages: 0 };
  for (const key of ['members', 'groups', 'tasks', 'messages']) {
    const ids = new Set(cur[key].map((r) => r.id));
    for (const rec of inc[key]) {
      if (rec && rec.id && !ids.has(rec.id)) { cur[key].push(stripSecrets(rec)); stats[key]++; }
    }
  }
  return { state: cur, stats };
}

module.exports = {
  PROVIDERS, TASK_STATUSES, DEFAULT_GROUPS, uid, emptyState, normalizeState,
  quotaStatus, parseMentions, MENTION_ALL, compareVersions, stripSecrets,
  buildDiscussionMessages, runDiscussion,
  migrateRetiredProviderModel, shouldAutoEnableApiMember,
  encryptBackup, decryptBackup, backupPreview, mergeState,
  boundPrincipalId, matchAgentBindings, apcMentionIds, apcThreadMemberIds, apcPendingMembers,
  groupDispatchRoute,
};
