'use strict';
const test = require('node:test');
const assert = require('node:assert');
const apc = require('../src/apc');
const core = require('../src/core');

/* In-memory fake AgentPeerChat server speaking the real API shapes. */
function fakeServer() {
  const calls = [];
  const principals = [
    { id: 'own_1', name: 'owner', kind: 'owner', active: 1, created_at: 'x' },
    { id: 'agt_fufu', name: '阿珍', kind: 'agent', active: 1, can_invite_agents: 0, can_help_owner_login: 0, created_at: 'x' },
    { id: 'agt_fish', name: '大鱼', kind: 'agent', active: 1, can_invite_agents: 1, can_help_owner_login: 1, created_at: 'x' },
    { id: 'agt_gemini', name: 'Gemini', kind: 'agent', active: 0, can_invite_agents: 1, can_help_owner_login: 1, created_at: 'x' },
  ];
  const threads = new Map();
  let seq = 0;
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ method: init.method, path: u.pathname + u.search, body, headers: init.headers });
    const json = (status, data) => ({ ok: status < 300, status, json: async () => data });
    /* Real server error shape: {error:{code,message,request_id}}. */
    const fail = (status, code, message) =>
      json(status, { error: { code, message, request_id: 'req-test' } });
    if (init.headers.Authorization !== 'Bearer test-owner-key' &&
        u.pathname !== '/api/v1/status') {
      return fail(401, 'unauthorized', 'Access key is invalid, expired, or revoked.');
    }
    if (u.pathname === '/api/v1/status') return json(200, { name: 'AgentPeerChat', version: '0.1.28', initialized: true });
    if (u.pathname === '/api/v1/me') return json(200, { principal: principals[0] });
    if (u.pathname === '/api/v1/principals' && init.method === 'GET') return json(200, { items: principals });
    if (u.pathname.startsWith('/api/v1/principals/') && init.method === 'PATCH') {
      const p = principals.find((x) => x.id === u.pathname.split('/').pop());
      Object.assign(p, { can_invite_agents: body.can_invite_agents ? 1 : 0,
        can_help_owner_login: body.can_help_owner_login ? 1 : 0 });
      return json(200, { principal: p });
    }
    if (u.pathname === '/api/v1/threads' && init.method === 'POST') {
      const all = ['own_1', ...body.members];
      if (all.some((id) => !principals.some((p) => p.id === id && p.active === 1))) {
        return fail(400, 'invalid_recipient', 'All participants must be active principals.');
      }
      const thread = { id: 'thr_1', title: body.title, kind: 'group',
        members: principals.filter((p) => body.members.includes(p.id) || p.kind === 'owner') };
      threads.set(thread.id, { thread, items: [] });
      return json(201, { thread });
    }
    if (u.pathname === '/api/v1/threads/thr_1/members') {
      if (body.members.some((id) => !principals.some((p) => p.id === id && p.active === 1))) {
        return fail(400, 'invalid_recipient', 'All participants must be active principals.');
      }
      return json(200, { members: principals.filter((p) => body.members.includes(p.id)) });
    }
    if (u.pathname === '/api/v1/messages' && init.method === 'POST') {
      assert.ok(init.headers['Idempotency-Key'], 'idempotency key required');
      if (body.mentions && body.mentions.some(
        (id) => !principals.some((p) => p.id === id && p.active === 1))) {
        return fail(400, 'invalid_mentions', 'Mention active members of this conversation other than yourself.');
      }
      const msg = { id: 'msg_' + (++seq), seq, thread_id: body.thread_id,
        sender_id: 'own_1', type: 'text', content: body.content,
        mentions: body.mentions, created_at: new Date().toISOString() };
      threads.get(body.thread_id).items.push(msg);
      /* Simulate 阿珍 replying when mentioned. */
      if (body.mentions && body.mentions.includes('agt_fufu')) {
        threads.get(body.thread_id).items.push({
          id: 'msg_' + (++seq), seq, thread_id: body.thread_id,
          sender_id: 'agt_fufu', type: 'text', content: '收到，我在群里了',
          created_at: new Date().toISOString() });
      }
      return json(201, { message: msg, replayed: false });
    }
    if (u.pathname === '/api/v1/threads/thr_1' && init.method === 'GET') {
      const after = Number(u.searchParams.get('after') || 0);
      const t = threads.get('thr_1');
      const items = t.items.filter((m) => m.seq > after);
      return json(200, { thread: t.thread, items,
        next_cursor: String(items.length ? items[items.length - 1].seq : after),
        has_more: false });
    }
    if (u.pathname === '/api/v1/pairings' && init.method === 'POST') {
      const principal = { id: 'agt_new', name: body.name, kind: 'agent', active: 0, created_at: 'x' };
      principals.push(principal);
      return json(201, { principal, name_required: false,
        pairing: { id: 'pair_1', code: 'secret-code',
          url: 'https://example.test/#agent-invite=secret-code',
          expires_at: '2026-12-31T00:00:00Z', approval_required: false } });
    }
    return fail(404, 'not_found', 'API endpoint not found.');
  };
  return { fetchImpl, calls, principals };
}

const BASE = 'https://example.test';
const KEY = 'test-owner-key';

test('apc normalizeServerUrl', () => {
  assert.strictEqual(apc.normalizeServerUrl('example.test/'), 'https://example.test');
  assert.strictEqual(apc.normalizeServerUrl('https://a.b/c/'), 'https://a.b/c');
  assert.strictEqual(apc.normalizeServerUrl('http://localhost:8787'), 'http://localhost:8787');
  assert.throws(() => apc.normalizeServerUrl('http://example.test'), /https/);
  assert.strictEqual(apc.normalizeServerUrl(''), '');
});

test('apc testConnection returns me + directory, bad key rejected', async () => {
  const { fetchImpl } = fakeServer();
  const r = await apc.testConnection(fetchImpl, BASE, KEY);
  assert.strictEqual(r.me.id, 'own_1');
  assert.deepStrictEqual(r.principals.filter((p) => p.kind === 'agent').map((p) => p.name),
    ['阿珍', '大鱼', 'Gemini']);
  await assert.rejects(() => apc.testConnection(fetchImpl, BASE, 'wrong'), /拒绝了这个 Key/);
});

test('apc create thread, send with mentions, pull reply back', async () => {
  const { fetchImpl, calls } = fakeServer();
  const thread = await apc.createThread(fetchImpl, BASE, KEY, '实验群', ['agt_fufu']);
  assert.strictEqual(thread.id, 'thr_1');
  const sent = await apc.sendMessage(fetchImpl, BASE, KEY, {
    threadId: 'thr_1', content: '@阿珍 在吗', mentions: ['agt_fufu'],
    idempotencyKey: 'client-1' });
  assert.strictEqual(sent.seq, 1);
  const page = await apc.pullThread(fetchImpl, BASE, KEY, 'thr_1', sent.seq);
  assert.strictEqual(page.items.length, 1);
  assert.strictEqual(page.items[0].sender_id, 'agt_fufu');
  assert.strictEqual(page.nextCursor, 2);
  /* Plain message: no mentions field at all (deliver-to-all semantics). */
  await apc.sendMessage(fetchImpl, BASE, KEY, {
    threadId: 'thr_1', content: '大家好', mentions: [], idempotencyKey: 'client-2' });
  const last = calls.filter((c) => c.path === '/api/v1/messages').pop();
  assert.ok(!('mentions' in last.body));
});

test('apc invite + lock permissions (least privilege)', async () => {
  const { fetchImpl, principals } = fakeServer();
  const inv = await apc.createInvite(fetchImpl, BASE, KEY, 'Gemini');
  assert.strictEqual(inv.principal.id, 'agt_new');
  assert.ok(inv.url.includes('#agent-invite='));
  const locked = await apc.lockPermissions(fetchImpl, BASE, KEY, 'agt_fish');
  assert.strictEqual(locked.can_invite_agents, 0);
  assert.strictEqual(locked.can_help_owner_login, 0);
  assert.strictEqual(principals.find((p) => p.id === 'agt_fish').can_invite_agents, 0);
});

test('core binding match: exact name, active only, manual unbind respected', () => {
  const members = [
    { id: 'm1', name: '阿珍', enabled: true },
    { id: 'm2', name: '大鱼', enabled: true, apcUnbound: true },
    { id: 'm3', name: 'Gemini', enabled: true, apcPrincipalId: 'agt_g' },
    { id: 'm4', name: '伊莲', enabled: true },
  ];
  const principals = [
    { id: 'agt_fufu', name: '阿珍', kind: 'agent', active: 1 },
    { id: 'agt_fish', name: '大鱼', kind: 'agent', active: 1 },
    { id: 'agt_yi', name: '伊莲', kind: 'agent', active: 0 },
  ];
  assert.deepStrictEqual(core.matchAgentBindings(members, principals), { m1: 'agt_fufu' });
});

test('core mention ids: named bound only, @所有人 expands, disabled skipped', () => {
  const pool = [
    { id: 'm1', name: '阿珍', enabled: true, apcPrincipalId: 'agt_fufu' },
    { id: 'm2', name: '大鱼', enabled: true, apcPrincipalId: 'agt_fish' },
    { id: 'm3', name: 'Gemini', enabled: false, apcPrincipalId: 'agt_g' },
    { id: 'm4', name: '伊莲', enabled: true },
  ];
  assert.deepStrictEqual(core.apcMentionIds('@阿珍 看一下', pool), ['agt_fufu']);
  assert.deepStrictEqual(core.apcMentionIds('@所有人 开会', pool), ['agt_fufu', 'agt_fish']);
  assert.deepStrictEqual(core.apcMentionIds('普通消息', pool), []);
  assert.deepStrictEqual(core.apcMentionIds('@伊莲 在吗', pool), []);
  assert.deepStrictEqual(core.apcThreadMemberIds(pool), ['agt_fufu', 'agt_fish']);
});

test('backup never contains apc owner key fields, keeps bindings', () => {
  const state = core.emptyState();
  state.settings.apcUrl = 'https://example.test';
  state.members.push({ id: 'm1', name: '阿珍', type: 'muse', enabled: true,
    apcPrincipalId: 'agt_fufu', apcKey: 'should-not-export' });
  const back = core.decryptBackup(core.encryptBackup(state, 'secret1'), 'secret1');
  assert.strictEqual(back.members[0].apcPrincipalId, 'agt_fufu');
  assert.ok(!('apcKey' in back.members[0]));
  assert.strictEqual(core.emptyState().settings.apcUrl, '');
});

test('apc real nested error shape: readable, status+code, no [object Object]', async () => {
  const { fetchImpl } = fakeServer();
  /* Pending member in create-thread: real server rejects whole call. */
  await assert.rejects(
    () => apc.createThread(fetchImpl, BASE, KEY, '测试', ['agt_fufu', 'agt_gemini']),
    (e) => {
      assert.ok(!e.message.includes('[object Object]'), e.message);
      assert.ok(e.message.includes('HTTP 400'), e.message);
      assert.ok(e.message.includes('invalid_recipient'), e.message);
      assert.ok(e.message.includes('All participants must be active principals.'), e.message);
      assert.ok(e.message.includes('还没激活'), e.message);
      return true;
    });
  await assert.rejects(
    () => apc.sendMessage(fetchImpl, BASE, KEY, {
      threadId: 'thr_1', content: '@Gemini 在吗', mentions: ['agt_gemini'],
      idempotencyKey: 'client-pending' }),
    /invalid_mentions/);
  assert.strictEqual(
    apc.serverErrorMessage(503, { error: { code: 'temporarily_unavailable',
      message: 'Storage is unavailable.', request_id: 'r1' } })
      .includes('[object Object]'), false);
  assert.ok(apc.serverErrorMessage(500, null).includes('HTTP 500'));
});

test('core thread/mention ids filter pending members when active set given', () => {
  const pool = [
    { id: 'm1', name: '阿珍', enabled: true, apcPrincipalId: 'agt_fufu' },
    { id: 'm2', name: '大鱼', enabled: true, apcPrincipalId: 'agt_fish' },
    { id: 'm3', name: 'Gemini', enabled: true, apcPrincipalId: 'agt_gemini' },
  ];
  const active = ['own_1', 'agt_fufu', 'agt_fish'];
  assert.deepStrictEqual(core.apcThreadMemberIds(pool, active), ['agt_fufu', 'agt_fish']);
  assert.deepStrictEqual(core.apcMentionIds('@所有人 开会', pool, active),
    ['agt_fufu', 'agt_fish']);
  assert.deepStrictEqual(core.apcMentionIds('@Gemini 在吗', pool, active), []);
  assert.deepStrictEqual(
    core.apcPendingMembers(pool, active).map((m) => m.name), ['Gemini']);
});

test('groupDispatchRoute: pending API member replies locally, active goes server', () => {
  const active = ['own_1', 'agt_fufu', 'agt_fish'];
  const pendingApi = { id: 'm3', name: 'Gemini', type: 'api', enabled: true, apcPrincipalId: 'agt_gemini' };
  const activeApi = { id: 'm2', name: '大鱼', type: 'api', enabled: true, apcPrincipalId: 'agt_fish' };
  const activeMuse = { id: 'm1', name: '阿珍', type: 'muse', enabled: true, apcPrincipalId: 'agt_fufu' };
  const pendingMuse = { id: 'm4', name: '伊莲', type: 'muse', enabled: true, apcPrincipalId: 'agt_yilian' };
  const unboundApi = { id: 'm5', name: '本地', type: 'api', enabled: true };
  /* Synced group: pending API falls back to local direct call (no bridge),
     activated members go via server only (no local double reply),
     pending Muse keeps the explain-and-wait route. */
  assert.strictEqual(core.groupDispatchRoute(pendingApi, true, active), 'local');
  assert.strictEqual(core.groupDispatchRoute(activeApi, true, active), 'server');
  assert.strictEqual(core.groupDispatchRoute(activeMuse, true, active), 'server');
  assert.strictEqual(core.groupDispatchRoute(pendingMuse, true, active), 'pending');
  assert.strictEqual(core.groupDispatchRoute(unboundApi, true, active), 'local');
  /* Unsynced group: everyone local, same as before. */
  assert.strictEqual(core.groupDispatchRoute(activeMuse, false, active), 'local');
  assert.strictEqual(core.groupDispatchRoute(pendingApi, false, active), 'local');
});
