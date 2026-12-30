'use strict';
/* AgentPeerChat (group-chat server) client. Main-process only: the owner
   access key never reaches the renderer and is never logged. All calls go
   through the injected fetch (Electron net.fetch -> system proxy). */

function normalizeServerUrl(raw) {
  let s = String(raw || '').trim().replace(/\/+$/, '');
  if (!s) return '';
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  let u;
  try { u = new URL(s); } catch { throw new Error('群聊服务器地址格式不对'); }
  if (u.protocol !== 'https:' && u.hostname !== 'localhost' && u.hostname !== '127.0.0.1') {
    throw new Error('群聊服务器地址必须用 https');
  }
  return (u.origin + u.pathname).replace(/\/+$/, '');
}

/* Real server errors are nested: {error:{code,message,request_id}}
   (src/index.ts fail()/ApiError). Flatten to readable Chinese with the
   HTTP status + code + server message; never "[object Object]". */
const ERROR_HINTS = {
  unauthorized: 'Key 无效、过期或已撤销',
  invalid_recipient: '有成员还没激活（待配对）或已被禁用，服务器只接受已激活成员',
  invalid_mentions: '被 @的成员不在服务器群里或还没激活',
  invalid_members: '群成员数量不对（除你外 1–31 人）',
  invalid_field: '请求字段不合服务器要求',
  not_found: '服务器上找不到这个对象（群或成员可能已被删）',
  forbidden: '这个 Key 没有权限做这件事（需要 owner access key）',
  member_limit: '服务器群人数已达上限 32',
  temporarily_unavailable: '服务器暂时不可用，稍后重试',
};
function serverErrorMessage(status, data) {
  const err = (data && typeof data === 'object' && data.error &&
    typeof data.error === 'object') ? data.error : null;
  const code = err && err.code ? String(err.code) : '';
  const message = err && err.message ? String(err.message)
    : (data && typeof data.message === 'string' ? data.message
      : (data && typeof data.error === 'string' ? data.error : ''));
  const hint = ERROR_HINTS[code] || '';
  const parts = ['HTTP ' + status];
  if (code) parts.push(code);
  if (message) parts.push(message);
  const detail = parts.join(' · ');
  if (status === 401 || status === 403) {
    return '群聊服务器拒绝了这个 Key（' + detail + '），确认填的是 owner access key' +
      (hint ? '。' + hint : '');
  }
  return '群聊服务器请求失败（' + detail + '）' + (hint ? '：' + hint : '');
}

async function req(fetchImpl, base, key, method, path, body, extraHeaders) {
  const url = normalizeServerUrl(base) + '/api/v1' + path;
  const headers = { ...(extraHeaders || {}) };
  if (key) headers.Authorization = 'Bearer ' + key;
  let payload;
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetchImpl(url, { method, headers, body: payload });
  } catch (e) {
    throw new Error('连不上群聊服务器（' + String((e && e.message) || e) +
      '）。检查地址，或确认系统代理/Clash 已开启。');
  }
  let data = null;
  try { data = await res.json(); } catch { /* non-JSON error page */ }
  if (!res.ok) throw new Error(serverErrorMessage(res.status, data));
  return data || {};
}

/* Connection test: public status + authenticated identity + directory. */
async function testConnection(fetchImpl, base, key) {
  const status = await req(fetchImpl, base, '', 'GET', '/status');
  if (!key) throw new Error('还没填 owner access key');
  const me = await req(fetchImpl, base, key, 'GET', '/me');
  const principals = await req(fetchImpl, base, key, 'GET', '/principals');
  return {
    status,
    me: me.principal || null,
    principals: principals.items || [],
  };
}

async function listPrincipals(fetchImpl, base, key) {
  const data = await req(fetchImpl, base, key, 'GET', '/principals');
  return data.items || [];
}

/* Creator (owner) is included automatically by the server. */
async function createThread(fetchImpl, base, key, title, memberPrincipalIds) {
  const data = await req(fetchImpl, base, key, 'POST', '/threads',
    { title, members: memberPrincipalIds, kind: 'group' });
  return data.thread;
}

async function addThreadMembers(fetchImpl, base, key, threadId, memberPrincipalIds) {
  const data = await req(fetchImpl, base, key, 'POST',
    '/threads/' + encodeURIComponent(threadId) + '/members',
    { members: memberPrincipalIds });
  return data.members || [];
}

/* mentions omitted entirely when empty: server semantics are "no mentions
   = deliver to everyone, mentions = deliver only to those named". */
async function sendMessage(fetchImpl, base, key, opts) {
  const body = { thread_id: opts.threadId, type: 'text', content: opts.content };
  if (opts.mentions && opts.mentions.length) body.mentions = opts.mentions;
  const data = await req(fetchImpl, base, key, 'POST', '/messages', body,
    { 'Idempotency-Key': opts.idempotencyKey });
  return data.message;
}

async function pullThread(fetchImpl, base, key, threadId, after, limit) {
  const data = await req(fetchImpl, base, key, 'GET',
    '/threads/' + encodeURIComponent(threadId) +
    '?after=' + (Number(after) || 0) + '&limit=' + (limit || 100));
  return {
    thread: data.thread || null,
    items: data.items || [],
    nextCursor: Number(data.next_cursor) || 0,
    hasMore: !!data.has_more,
  };
}

/* One-use 24h invitation for a new Agent identity. The returned link is
   shown to the owner for copying only; never logged. */
async function createInvite(fetchImpl, base, key, name) {
  const data = await req(fetchImpl, base, key, 'POST', '/pairings', { name });
  const pairing = data.pairing || {};
  return {
    principal: data.principal || null,
    url: pairing.url || '',
    expiresAt: pairing.expires_at || '',
  };
}

/* Least privilege (Abe: 关掉，实验最小权限): withdraw invite + owner
   sign-in-help delegation from an activated Agent. */
async function lockPermissions(fetchImpl, base, key, principalId) {
  const data = await req(fetchImpl, base, key, 'PATCH',
    '/principals/' + encodeURIComponent(principalId),
    { active: true, can_invite_agents: false, can_help_owner_login: false });
  return data.principal || null;
}

module.exports = {
  normalizeServerUrl, serverErrorMessage, testConnection, listPrincipals, createThread,
  addThreadMembers, sendMessage, pullThread, createInvite, lockPermissions,
};
