'use strict';
const test = require('node:test');
const assert = require('node:assert');
const api = require('../src/api');

const openaiMember = { kind: 'openai', baseUrl: 'https://api.example.com/v1', model: 'm-1' };
const geminiMember = { kind: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-3.8-flash' };

function mockFetch(capture, json, ok = true, status = 200) {
  return async (url, init) => {
    capture.url = url; capture.init = init;
    return { ok, status, json: async () => json };
  };
}

test('openai-compatible chat request and parse (mock)', async () => {
  const cap = {};
  const res = await api.chat(openaiMember,
    [{ role: 'user', content: 'hi' }], 'sk-test',
    mockFetch(cap, { choices: [{ message: { content: 'hello' } }], usage: { total_tokens: 12 } }));
  assert.equal(cap.url, 'https://api.example.com/v1/chat/completions');
  assert.equal(cap.init.headers.Authorization, 'Bearer sk-test');
  assert.equal(JSON.parse(cap.init.body).model, 'm-1');
  assert.deepEqual(res, { text: 'hello', tokens: 12 });
});

test('gemini chat request and parse (mock)', async () => {
  const cap = {};
  const res = await api.chat(geminiMember,
    [{ role: 'system', content: 'be brief' }, { role: 'user', content: 'hi' }], 'g-key',
    mockFetch(cap, {
      candidates: [{ content: { parts: [{ text: '你' }, { text: '好' }] } }],
      usageMetadata: { totalTokenCount: 7 },
    }));
  assert.ok(cap.url.endsWith('/models/gemini-3.8-flash:generateContent'));
  assert.equal(cap.init.headers['x-goog-api-key'], 'g-key');
  const body = JSON.parse(cap.init.body);
  assert.equal(body.systemInstruction.parts[0].text, 'be brief');
  assert.deepEqual(res, { text: '你好', tokens: 7 });
});

test('chat error surfaces provider message (mock)', async () => {
  await assert.rejects(
    api.chat(openaiMember, [{ role: 'user', content: 'hi' }], 'bad',
      mockFetch({}, { error: { message: 'invalid key' } }, false, 401)),
    /invalid key/);
});

test('connection test uses models endpoint and validates the model (mock)', async () => {
  const cap = {};
  const r = await api.testConnection(openaiMember, 'sk-test',
    mockFetch(cap, { data: [{ id: 'm-1' }, { id: 'm-2' }] }));
  assert.equal(r.ok, true);
  assert.equal(r.model, 'm-1');
  assert.equal(cap.url, 'https://api.example.com/v1/models');
  await assert.rejects(api.testConnection(openaiMember, '', mockFetch({}, {})), /未填写 API Key/);
  await assert.rejects(
    api.testConnection({ ...openaiMember, model: '' }, 'sk-test', mockFetch({}, { data: [] })),
    /未填写模型名/);
});

test('connection test rejects a retired/unknown model and lists available ones (mock)', async () => {
  const member = { kind: 'openai', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' };
  await assert.rejects(
    api.testConnection(member, 'sk-test',
      mockFetch({}, { data: [{ id: 'deepseek-flash' }, { id: 'deepseek-v4-pro' }] })),
    /模型 deepseek-chat 不存在，可用模型：deepseek-flash、deepseek-v4-pro/);
});

test('listModels parses OpenAI-style and Gemini-style lists (mock)', async () => {
  const cap = {};
  const openai = await api.listModels(openaiMember, 'sk-test',
    mockFetch(cap, { data: [{ id: 'a' }, { id: 'a' }, { id: 'b' }] }));
  assert.deepEqual(openai.models, ['a', 'b']);
  assert.equal(cap.init.headers.Authorization, 'Bearer sk-test');
  const gcap = {};
  const gemini = await api.listModels(geminiMember, 'g-key', mockFetch(gcap, {
    models: [
      { name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] },
      { name: 'models/gemini-helium' },
    ],
  }));
  assert.deepEqual(gemini.models, ['gemini-3.8-flash', 'gemini-helium']);
  assert.ok(gcap.url.endsWith('/models?pageSize=1000'));
  assert.equal(gcap.init.headers['x-goog-api-key'], 'g-key');
  await assert.rejects(
    api.listModels(openaiMember, 'bad',
      mockFetch({}, { error: { message: 'invalid key' } }, false, 401)),
    /拉取模型失败：HTTP 401：invalid key/);
  await assert.rejects(
    api.listModels(openaiMember, 'sk-test', mockFetch({}, { data: [] })),
    /接口未返回可用模型/);
});

test('chat 500 surfaces a Chinese retired-model hint (mock)', async () => {
  await assert.rejects(
    api.chat(openaiMember, [{ role: 'user', content: 'hi' }], 'sk-test',
      mockFetch({}, { error: { message: 'Internal Server Error' } }, false, 500)),
    /服务商内部错误.*拉取模型/);
});

test('deepseek balance parse (mock)', async () => {
  const member = { ...openaiMember, balanceUrl: 'https://api.deepseek.com/user/balance' };
  const b = await api.fetchBalance(member, 'sk-test',
    mockFetch({}, { balance_infos: [{ currency: 'CNY', total_balance: '10.50' }] }));
  assert.deepEqual(b, { currency: 'CNY', total: '10.50' });
});

test('connection failure carries the system-proxy hint (mock)', async () => {
  const dead = async () => { throw new Error('fetch failed'); };
  await assert.rejects(
    api.chat(geminiMember, [{ role: 'user', content: 'hi' }], 'sk-test', dead),
    /无法连接接口地址（fetch failed）。若该服务商需代理，请确认系统代理\/Clash 已开启/);
  await assert.rejects(
    api.testConnection(geminiMember, 'sk-test', dead),
    /连接测试失败：无法连接接口地址.*系统代理\/Clash/);
  await assert.rejects(
    api.fetchBalance({ ...openaiMember, balanceUrl: 'https://api.deepseek.com/user/balance' }, 'sk-test', dead),
    /余额查询失败：无法连接接口地址.*系统代理\/Clash/);
});
