'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const core = require('../src/core');
const { JsonStore } = require('../src/store');

test('initial state is empty and generic', () => {
  const s = core.emptyState();
  assert.equal(s.members.length, 0);
  assert.equal(s.tasks.length, 0);
  assert.match(s.settings.updateUrl, /^https:\/\/raw\.githubusercontent\.com\//);
  /* Unconfigured legacy state gets the preset; user-cleared stays cleared. */
  assert.equal(core.normalizeState({ settings: { updateUrl: '' } }).settings.updateUrl, s.settings.updateUrl);
  assert.equal(core.normalizeState({ settings: { updateUrl: '', updateUrlUserSet: true } }).settings.updateUrl, '');
});

test('quota expiry and low threshold', () => {
  const now = 1_000_000_000_000;
  assert.equal(core.quotaStatus({ weekly: 50, updatedAt: now }, now).low, false);
  assert.equal(core.quotaStatus({ weekly: 15, updatedAt: now }, now).low, true);
  assert.equal(core.quotaStatus({ weekly: 90, updatedAt: now - 25 * 3600e3 }, now).expired, true);
  assert.equal(core.quotaStatus({ weekly: 90, updatedAt: now - 23 * 3600e3 }, now).expired, false);
  assert.equal(core.quotaStatus(null, now).min, null);
});

test('mention parsing matches member names', () => {
  const members = [{ name: 'DeepSeek' }, { name: 'MemberA' }];
  assert.deepEqual(core.parseMentions('@DeepSeek 帮我看看', members).map((m) => m.name), ['DeepSeek']);
  assert.equal(core.parseMentions('大家好', members).length, 0);
});

test('mention parsing: @所有人 marker, multiple mentions, dedupe', () => {
  const members = [{ id: 'a', name: '阿珍' }, { id: 'b', name: 'DeepSeek' }];
  const all = core.parseMentions('@所有人 开会了', members);
  assert.equal(all.length, 1);
  assert.equal(all[0].mentionAll, true);
  assert.equal(all[0].name, '所有人');
  assert.deepEqual(
    core.parseMentions('@阿珍 @DeepSeek @阿珍 一起来', members).map((m) => m.name),
    ['阿珍', 'DeepSeek']);
  assert.deepEqual(
    core.parseMentions('@所有人 @阿珍 重点看', members).map((m) => m.name),
    ['所有人', '阿珍']);
});

test('mention parsing: longest name wins on prefix conflict', () => {
  const members = [{ id: 'a', name: '阿珍' }, { id: 'b', name: '阿珍2' }];
  assert.deepEqual(core.parseMentions('@阿珍2 你来', members).map((m) => m.name), ['阿珍2']);
  assert.deepEqual(core.parseMentions('@阿珍 你来', members).map((m) => m.name), ['阿珍']);
  assert.deepEqual(
    core.parseMentions('@阿珍2 @阿珍 都来', members).map((m) => m.name),
    ['阿珍2', '阿珍']);
});

test('version compare', () => {
  assert.equal(core.compareVersions('1.0.1', '1.0.0'), 1);
  assert.equal(core.compareVersions('1.0.0', '1.0.0'), 0);
  assert.equal(core.compareVersions('0.9.9', '1.0.0'), -1);
});

test('encrypted backup roundtrip strips secrets', () => {
  const s = core.emptyState();
  s.members.push({ id: 'm1', name: 'Test', type: 'api', apiKey: 'sk-secret-value' });
  const text = core.encryptBackup(s, 'password123');
  assert.ok(!text.includes('sk-secret-value'));
  const back = core.decryptBackup(text, 'password123');
  assert.equal(back.members[0].name, 'Test');
  assert.equal(back.members[0].apiKey, undefined);
  assert.throws(() => core.decryptBackup(text, 'wrong-password'), /口令不对/);
  assert.throws(() => core.encryptBackup(s, '123'), /至少 6 位/);
});

test('merge import only adds, never deletes or overwrites', () => {
  const cur = core.emptyState();
  cur.members.push({ id: 'm1', name: 'Original' });
  cur.tasks.push({ id: 't1', title: 'Keep me' });
  const inc = core.emptyState();
  inc.members.push({ id: 'm1', name: 'Changed' }, { id: 'm2', name: 'New' });
  inc.tasks.push({ id: 't2', title: 'Imported' });
  const { state, stats } = core.mergeState(cur, inc);
  assert.equal(state.members.find((m) => m.id === 'm1').name, 'Original');
  assert.equal(state.members.length, 2);
  assert.equal(state.tasks.length, 2);
  assert.equal(stats.members, 1);
  assert.equal(stats.tasks, 1);
});

test('json store save and load', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mac-test-'));
  const store = new JsonStore(path.join(dir, 'data.json'));
  const s = core.emptyState();
  s.members.push({ id: 'm1', name: 'A' });
  store.save(s);
  assert.equal(store.load().members[0].name, 'A');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('theme settings default and sanitize old data', () => {
  const s = core.emptyState();
  assert.equal(s.settings.themeMode, 'light');
  assert.equal(s.settings.themeColor, 'violet');
  const old = core.normalizeState({ members: [], settings: { updateUrl: 'x' } });
  assert.equal(old.settings.themeMode, 'light');
  assert.equal(old.settings.themeColor, 'violet');
  const bad = core.normalizeState({ settings: { themeMode: 'neon', themeColor: 'plaid' } });
  assert.equal(bad.settings.themeMode, 'light');
  assert.equal(bad.settings.themeColor, 'violet');
  const dark = core.normalizeState({ settings: { themeMode: 'dark', themeColor: 'pink' } });
  assert.equal(dark.settings.themeMode, 'dark');
  assert.equal(dark.settings.themeColor, 'pink');
});

test('provider presets use current model names', () => {
  const byId = Object.fromEntries(core.PROVIDERS.map((p) => [p.id, p.model]));
  assert.equal(byId.deepseek, 'deepseek-flash');
  assert.equal(byId.gemini, 'gemini-3.8-flash');
  assert.equal(byId.openai, 'gpt-6-luna');
  assert.equal(byId.claude, 'claude-sonnet-5-6');
  assert.equal(byId.qwen, 'qwen-plus');
});

test('API member auto-enable only on key actions, never plain edits', () => {
  const f = core.shouldAutoEnableApiMember;
  assert.equal(f({ isNew: true, enteredKey: true }), true); // new + key, untested
  assert.equal(f({ isNew: true, enteredKey: false }), false); // new, no key yet
  assert.equal(f({ isNew: false, enteredKey: true }), true); // edit + newly entered key
  assert.equal(f({ isNew: false, hasExistingKey: true, testSucceeded: true }), true);
  assert.equal(f({ isNew: false, hasExistingKey: true, testSucceeded: false }), false);
  assert.equal(f({ isNew: false, hasExistingKey: false, testSucceeded: true }), false);
});

test('retired preset models migrate only on official endpoints', () => {
  const s = core.normalizeState({ members: [
    { id: 'a', type: 'api', providerId: 'deepseek',
      baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
    { id: 'b', type: 'api', providerId: 'deepseek',
      baseUrl: 'https://api.deepseek.com/v1/', model: 'deepseek-reasoner' },
    { id: 'c', type: 'api', providerId: 'custom',
      baseUrl: 'https://gateway.example.com/v1', model: 'deepseek-chat' },
    { id: 'd', type: 'api', providerId: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-2.0-flash' },
    { id: 'e', type: 'api', providerId: 'claude',
      baseUrl: 'https://api.anthropic.com/v1', model: 'claude-sonnet-4-5' },
  ] });
  assert.deepEqual(s.members.map((m) => m.model),
    ['deepseek-flash', 'deepseek-flash', 'deepseek-chat', 'gemini-3.8-flash', 'claude-sonnet-5-6']);
});

/* ---------- multi-round discussion (no round limit; user says 停) ---------- */
const discMembers = [
  { id: 'fish', name: '大鱼', type: 'api', role: '文本顾问' },
  { id: 'gem', name: 'Gemini', type: 'api', role: '文案顾问' },
];

test('discussion context labels who said what, incl. user interjections', () => {
  const messages = [
    { from: 'me', kind: 'text', text: '话题：新品定价多少合适' },
    { from: 'fish', kind: 'text', text: '先看成本，留 25% 利润' },
    { from: 'sys', kind: 'sys', text: '讨论开始' },
    { from: 'me', kind: 'text', text: '插一句：竞品卖 499' },
  ];
  const forGem = core.buildDiscussionMessages({
    member: discMembers[1], participants: discMembers, messages,
    nameOf: (id) => (discMembers.find((m) => m.id === id) || {}).name,
  });
  assert.equal(forGem[0].role, 'system');
  assert.match(forGem[0].content, /你是「Gemini」/);
  assert.match(forGem[0].content, /参与者：大鱼、Gemini/);
  const body = forGem.slice(1).map((m) => m.content).join('\n');
  assert.match(body, /【我】话题：新品定价多少合适/);
  assert.match(body, /【大鱼】先看成本/); /* other member labelled */
  assert.match(body, /【我】插一句：竞品卖 499/); /* interjection in context */
  assert.ok(!body.includes('讨论开始')); /* system messages excluded */
  assert.match(forGem[forGem.length - 1].content, /轮到你（Gemini）/);
  /* Speaker's own earlier line is an assistant turn, not labelled. */
  const forFish = core.buildDiscussionMessages({
    member: discMembers[0], participants: discMembers,
    messages: [...messages, { from: 'gem', kind: 'text', text: '同意，再看竞品价' }],
    nameOf: (id) => (discMembers.find((m) => m.id === id) || {}).name,
  });
  const own = forFish.find((m) => m.content.includes('先看成本'));
  assert.equal(own.role, 'assistant');
  assert.ok(forFish.some((m) => m.content === '【Gemini】同意，再看竞品价'));
});

test('discussion rotates in order until stop is requested (发「停」)', async () => {
  const order = [];
  let stop = false;
  const result = await core.runDiscussion({
    participants: discMembers,
    shouldStop: () => stop,
    speak: async (member) => {
      order.push(member.name);
      if (order.length === 5) stop = true; /* user sends 停 during 5th turn */
    },
  });
  /* In-flight turn finishes and shows, then it stops before the next. */
  assert.deepEqual(order, ['大鱼', 'Gemini', '大鱼', 'Gemini', '大鱼']);
  assert.equal(result.completed, 5);
  assert.equal(result.stopped, true);
  assert.equal(result.allFailed, false);
});

test('discussion: stop button flag before first turn means zero calls', async () => {
  let calls = 0;
  const result = await core.runDiscussion({
    participants: discMembers,
    shouldStop: () => true,
    speak: async () => { calls++; },
  });
  assert.equal(calls, 0);
  assert.equal(result.completed, 0);
  assert.equal(result.stopped, true);
});

test('discussion: failure is skipped, twice-consecutive leaves, others continue', async () => {
  const order = [];
  const failures = [];
  let stop = false;
  const result = await core.runDiscussion({
    participants: discMembers,
    shouldStop: () => stop,
    speak: async (member) => {
      order.push(member.name);
      if (member.id === 'gem') throw new Error('接口 500');
      if (order.filter((n) => n === '大鱼').length === 3) stop = true;
    },
    onFailure: (member, e, leaves) => failures.push([member.name, leaves]),
  });
  assert.deepEqual(order, ['大鱼', 'Gemini', '大鱼', 'Gemini', '大鱼']);
  assert.deepEqual(failures, [['Gemini', false], ['Gemini', true]]);
  assert.deepEqual(result.removedIds, ['gem']);
  assert.equal(result.completed, 3);
  assert.equal(result.allFailed, false);
});

test('discussion: all participants failing ends it by itself', async () => {
  const result = await core.runDiscussion({
    participants: discMembers,
    shouldStop: () => false,
    speak: async () => { throw new Error('连不上'); },
  });
  assert.equal(result.completed, 0);
  assert.equal(result.allFailed, true);
  assert.equal(result.failures.length, 4); /* each member tried twice */
});

test('discussion: single participant keeps going until stopped', async () => {
  let n = 0;
  const result = await core.runDiscussion({
    participants: [discMembers[0]],
    shouldStop: () => n >= 3,
    speak: async () => { n++; },
  });
  assert.equal(result.completed, 3);
  assert.equal(result.stopped, true);
});
