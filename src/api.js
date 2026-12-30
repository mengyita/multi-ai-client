'use strict';
/* AI provider calls. fetchImpl injectable for tests; no real keys in tests. */

function trimSlash(u) { return String(u || '').replace(/\/+$/, ''); }

/* Appended to connection failures: some providers (Gemini) are only
   reachable through a proxy, and a stopped Clash looks identical to a
   dead endpoint from here. */
const PROXY_HINT = '若该服务商需代理，请确认系统代理/Clash 已开启';

function buildChatRequest(member, messages, apiKey) {
  const base = trimSlash(member.baseUrl);
  if (!base) throw new Error('未填写接口地址');
  if (!member.model) throw new Error('未填写模型名');
  if (member.kind === 'gemini') {
    const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
    const contents = messages.filter((m) => m.role !== 'system').map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }],
    }));
    const body = { contents };
    if (system) body.systemInstruction = { parts: [{ text: system }] };
    return {
      url: `${base}/models/${encodeURIComponent(member.model)}:generateContent`,
      init: {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify(body),
      },
    };
  }
  return {
    url: `${base}/chat/completions`,
    init: {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model: member.model, messages }),
    },
  };
}

function parseChatResponse(member, json) {
  if (member.kind === 'gemini') {
    const parts = json && json.candidates && json.candidates[0] &&
      json.candidates[0].content && json.candidates[0].content.parts;
    const text = Array.isArray(parts) ? parts.map((p) => p.text || '').join('') : '';
    const tokens = (json && json.usageMetadata && json.usageMetadata.totalTokenCount) || 0;
    if (!text) throw new Error('Gemini 返回为空');
    return { text, tokens };
  }
  const choice = json && json.choices && json.choices[0];
  const text = choice && choice.message && choice.message.content;
  const tokens = (json && json.usage && json.usage.total_tokens) || 0;
  if (!text) throw new Error('接口返回为空');
  return { text, tokens };
}

async function chat(member, messages, apiKey, fetchImpl) {
  const doFetch = fetchImpl || fetch;
  const { url, init } = buildChatRequest(member, messages, apiKey);
  let res;
  try {
    res = await doFetch(url, init);
  } catch (e) {
    throw new Error(`无法连接接口地址（${e.message}）。${PROXY_HINT}`);
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const detail = (json.error && (json.error.message || json.error.code)) || '';
    if (res.status >= 500 || /internal server error/i.test(detail)) {
      throw new Error(`服务商内部错误（HTTP ${res.status}${detail ? '：' + detail : ''}），` +
        '可能是模型名已退役或服务商故障，请在成员编辑里点「拉取模型」确认模型可用');
    }
    if (res.status === 401 || res.status === 403) {
      throw new Error(`API Key 无效或无权限（HTTP ${res.status}${detail ? '：' + detail : ''}）`);
    }
    if (res.status === 404) {
      throw new Error(`接口或模型不存在（HTTP 404${detail ? '：' + detail : ''}），` +
        '请在成员编辑里点「拉取模型」重新选模型');
    }
    throw new Error(detail || `HTTP ${res.status}`);
  }
  return parseChatResponse(member, json);
}

function providerErrorMessage(json, status) {
  const detail = json && json.error && (json.error.message || json.error.code);
  return detail ? `HTTP ${status}：${detail}` : `HTTP ${status}`;
}

/* Model ids from either OpenAI-style {data:[{id}]} or Gemini-style
   {models:[{name:"models/<id>", supportedGenerationMethods:[...]}]}. */
function extractModelIds(member, json) {
  const ids = [];
  const seen = new Set();
  const add = (id) => {
    const clean = String(id || '').trim().replace(/^models\//, '');
    if (clean && !seen.has(clean)) { seen.add(clean); ids.push(clean); }
  };
  if (member && member.kind === 'gemini') {
    for (const m of (json && Array.isArray(json.models) ? json.models : [])) {
      const methods = m && m.supportedGenerationMethods;
      if (Array.isArray(methods) && methods.length && !methods.includes('generateContent')) continue;
      add(m && (m.baseModelId || m.name));
    }
  } else {
    for (const m of (json && Array.isArray(json.data) ? json.data : [])) add(m && m.id);
    /* Some OpenAI-compatible gateways return the Gemini-style shape. */
    if (!ids.length) {
      for (const m of (json && Array.isArray(json.models) ? json.models : [])) {
        add(m && (m.id || m.baseModelId || m.name));
      }
    }
  }
  return ids;
}

/* GET {base}/models with the entered Key, or the saved Key resolved by the
   main process. The Key is used for this request only and never returned. */
async function listModels(member, apiKey, fetchImpl) {
  const doFetch = fetchImpl || fetch;
  const base = trimSlash(member && member.baseUrl);
  if (!base) throw new Error('未填写接口地址');
  if (!apiKey) throw new Error('未填写 API Key');
  const isGemini = member.kind === 'gemini';
  const url = isGemini ? `${base}/models?pageSize=1000` : `${base}/models`;
  const headers = isGemini
    ? { 'x-goog-api-key': apiKey }
    : { Authorization: `Bearer ${apiKey}` };
  let res;
  try {
    res = await doFetch(url, { method: 'GET', headers });
  } catch (e) {
    throw new Error(`拉取模型失败：无法连接接口地址（${e.message}）。${PROXY_HINT}`);
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`拉取模型失败：${providerErrorMessage(json, res.status)}`);
  const models = extractModelIds(member, json);
  if (!models.length) throw new Error('拉取模型失败：接口未返回可用模型，请检查接口地址');
  return { ok: true, models };
}

/* Connection test without spending chat tokens: the endpoint must answer
   AND the filled model must exist in its /models list (a retired model
   name otherwise passes the test and only fails on the first real call). */
async function testConnection(member, apiKey, fetchImpl) {
  const model = String((member && member.model) || '').trim();
  if (!model) throw new Error('未填写模型名');
  let listed;
  try {
    listed = await listModels(member, apiKey, fetchImpl);
  } catch (e) {
    throw new Error(e.message.replace(/^拉取模型失败/, '连接测试失败'));
  }
  if (!listed.models.includes(model)) {
    const shown = listed.models.slice(0, 20).join('、');
    const more = listed.models.length > 20 ? ` 等 ${listed.models.length} 个` : '';
    throw new Error(`模型 ${model} 不存在，可用模型：${shown}${more}`);
  }
  return { ok: true, model, models: listed.models };
}

async function fetchBalance(member, apiKey, fetchImpl) {
  if (!member.balanceUrl) throw new Error('该服务商未配置余额接口');
  const doFetch = fetchImpl || fetch;
  let res;
  try {
    res = await doFetch(member.balanceUrl, {
      method: 'GET', headers: { Authorization: `Bearer ${apiKey}` },
    });
  } catch (e) {
    throw new Error(`余额查询失败：无法连接接口地址（${e.message}）。${PROXY_HINT}`);
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`余额查询失败：HTTP ${res.status}`);
  const info = Array.isArray(json.balance_infos) ? json.balance_infos[0] : null;
  if (!info) throw new Error('余额接口返回格式未知');
  return { currency: info.currency, total: info.total_balance };
}

module.exports = {
  buildChatRequest, parseChatResponse, chat, extractModelIds, listModels,
  testConnection, fetchBalance,
};
