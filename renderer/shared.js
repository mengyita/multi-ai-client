'use strict';
/* Platform-neutral UI logic, shared with a future Capacitor shell. No Electron APIs here. */
const Shared = {
  PROVIDERS: [
    { id: 'gemini', name: 'Gemini', kind: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-3.8-flash' },
    { id: 'deepseek', name: 'DeepSeek', kind: 'openai', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-flash', balanceUrl: 'https://api.deepseek.com/user/balance' },
    { id: 'openai', name: 'OpenAI', kind: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-6-luna' },
    { id: 'claude', name: 'Claude', kind: 'openai', baseUrl: 'https://api.anthropic.com/v1', model: 'claude-sonnet-5-6' },
    { id: 'qwen', name: '通义千问', kind: 'openai', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' },
    { id: 'doubao', name: '豆包', kind: 'openai', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', model: '' },
    { id: 'custom', name: '自定义 OpenAI 兼容', kind: 'openai', baseUrl: '', model: '' },
  ],
  TASK_STATUSES: ['待批准', '进行中', '待验收', '已完成', '已阻塞', '已驳回'],
  /* Mirror of src/core.js: auto-enable only on a newly entered Key, or a
     successful test with the saved Key; plain edits keep the user's switch. */
  shouldAutoEnableApiMember(opts) {
    const o = opts || {};
    if (o.enteredKey) return true;
    return !o.isNew && !!o.hasExistingKey && !!o.testSucceeded;
  },
  quotaStatus(quota, now) {
    const t = now || Date.now();
    if (!quota || !quota.updatedAt) return { expired: false, low: false, min: null };
    const vals = ['weekly', 'extra', 'video'].map((k) => quota[k])
      .filter((v) => typeof v === 'number' && Number.isFinite(v));
    const min = vals.length ? Math.min.apply(null, vals) : null;
    return { expired: t - quota.updatedAt > 24 * 3600 * 1000, low: min !== null && min <= 15, min };
  },
  /* Left-to-right scan, longest name wins at each '@' (@阿珍2 ≠ 阿珍).
     '@所有人' yields a { mentionAll: true } marker for the caller to expand. */
  parseMentions(text, members) {
    const str = String(text || '');
    const all = { id: '__mention_all__', name: '所有人', mentionAll: true };
    const candidates = [all].concat((members || []).filter((m) => m && m.name))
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
  },
  /* Mirror of src/core.js AgentPeerChat binding helpers (v2.4). */
  boundPrincipalId(member) {
    return member && member.apcPrincipalId ? String(member.apcPrincipalId) : '';
  },
  matchAgentBindings(members, principals) {
    const agents = (principals || []).filter((p) => p && p.kind === 'agent' && p.active === 1);
    const taken = new Set((members || []).map((m) => Shared.boundPrincipalId(m)).filter(Boolean));
    const out = {};
    for (const m of members || []) {
      if (!m || Shared.boundPrincipalId(m) || m.apcUnbound) continue;
      const hit = agents.find((p) => p.name === m.name && !taken.has(p.id));
      if (hit) { out[m.id] = hit.id; taken.add(hit.id); }
    }
    return out;
  },
  apcMentionIds(text, groupMembers, activePrincipalIds) {
    const pool = (groupMembers || []).filter(Boolean);
    const hits = Shared.parseMentions(text, pool);
    const active = activePrincipalIds ? new Set(activePrincipalIds) : null;
    const ids = [];
    const add = (m) => {
      const pid = Shared.boundPrincipalId(m);
      if (pid && m.enabled && (!active || active.has(pid)) && !ids.includes(pid)) ids.push(pid);
    };
    if (hits.some((h) => h.mentionAll)) pool.forEach(add);
    else hits.forEach(add);
    return ids;
  },
  apcThreadMemberIds(groupMembers, activePrincipalIds) {
    const active = activePrincipalIds ? new Set(activePrincipalIds) : null;
    const ids = [];
    for (const m of groupMembers || []) {
      const pid = Shared.boundPrincipalId(m);
      if (pid && m.enabled && (!active || active.has(pid)) && !ids.includes(pid)) ids.push(pid);
    }
    return ids;
  },
  apcPendingMembers(groupMembers, activePrincipalIds) {
    const active = new Set(activePrincipalIds || []);
    return (groupMembers || []).filter((m) => m && m.enabled &&
      Shared.boundPrincipalId(m) && !active.has(Shared.boundPrincipalId(m)));
  },
  /* Mirror of src/core.js groupDispatchRoute: 'server' only for bound +
     activated members in a synced group (no local double reply);
     'pending' only for bound-but-unactivated Muse members; pending
     API members fall back to local direct call ('local'). */
  groupDispatchRoute(member, serverSynced, activePrincipalIds) {
    const pid = Shared.boundPrincipalId(member);
    if (!serverSynced || !pid) return 'local';
    const active = new Set(activePrincipalIds || []);
    if (active.has(pid)) return 'server';
    return member && member.type === 'muse' ? 'pending' : 'local';
  },
  /* Mirror of src/core.js discussion logic (API members only; Muse
     account members never auto-speak in the group). */
  buildDiscussionMessages(opts) {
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
  },
  /* Rotates forever until shouldStop() (checked before each turn; the
     in-flight turn finishes and shows, then it stops). Failed turns are
     skipped; twice-consecutive failure leaves; all left = auto-end. */
  async runDiscussion(opts) {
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
  },
};
window.Shared = Shared;
