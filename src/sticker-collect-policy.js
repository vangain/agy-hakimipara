import { parsePlatformKey } from './platform-key.js';

export const STICKER_COLLECT_LIMIT_BOUNDS = {
  maxPerTurn: { min: 0, max: 30, fallback: 1 },
  maxPerMinute: { min: 0, max: 120, fallback: 2 },
  maxPerHour: { min: 0, max: 1000, fallback: 10 },
};
export const MAX_SESSION_OVERRIDES = 100;
export const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const scopes = ['group', 'private', 'ownerPrivate'];
const own = (obj, key) => obj && Object.hasOwn(obj, key) ? obj[key] : undefined;

function isPlainObject(value) {
  if (!isRecord(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
}

function normalizeLimit(value, max) {
  if (typeof value === 'string') {
    const s = value.trim();
    if (!/^\d+(?:\.\d+)?$/.test(s)) return null;
    if (/^0+(?:\.0+)?$/.test(s)) return 0;
    value = Number(s); // 非零小数即使下溢也至少为 1。
  } else if (value === 0) return 0;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return Math.min(max, Math.max(1, Math.round(value)));
}

export function normalizeStickerCollectRule(raw, { allowPartial = true } = {}) {
  const rule = {};
  const input = isRecord(raw) ? raw : {};
  if (Object.hasOwn(input, 'enabled') && typeof input.enabled === 'boolean') rule.enabled = input.enabled;
  else if (!allowPartial) rule.enabled = true;
  for (const [key, { max, fallback }] of Object.entries(STICKER_COLLECT_LIMIT_BOUNDS)) {
    const n = normalizeLimit(own(input, key), max);
    if (n !== null) rule[key] = n;
    else if (!allowPartial) rule[key] = fallback;
  }
  return Object.keys(rule).length ? rule : null;
}

function sessionKey(raw) {
  const parsed = parsePlatformKey(raw);
  return parsed?.explicit === true ? parsed.key : null;
}

export function normalizeStickerCollectOverrides(rawMap, { onWarning } = {}) {
  const out = {};
  if (!isRecord(rawMap)) return out;
  for (const [key, value] of Object.entries(rawMap)) {
    const ck = sessionKey(key);
    if (!ck) {
      onWarning?.('已忽略无效或未明确平台的收藏会话覆盖');
      continue;
    }
    const rule = normalizeStickerCollectRule(value);
    if (rule) out[ck] = rule;
  }
  if (Object.keys(out).length > MAX_SESSION_OVERRIDES) onWarning?.('收藏会话覆盖已超过上限，保留存量，仅允许更新和删除');
  return out;
}

export function normalizeStickerCollectConfig(rawCollect, prevCollect = {}, { onWarning } = {}) {
  const raw = isRecord(rawCollect) ? rawCollect : {};
  const prev = isRecord(prevCollect) ? prevCollect : {};
  const out = { ...prev, ...raw };
  delete out.sessionOverridePatch;
  for (const key of FORBIDDEN_KEYS) delete out[key];
  // 全局字段按项合并，非法输入保留旧值。未配置的默认值在读取时补齐。
  const base = normalizeStickerCollectRule(prev, { allowPartial: false });
  const patch = normalizeStickerCollectRule(raw);
  for (const key of Object.keys(base)) {
    if (Object.hasOwn(out, key)) out[key] = patch?.[key] ?? base[key];
  }
  for (const scope of scopes) {
    const rule = normalizeStickerCollectRule(own(out, scope));
    if (rule) out[scope] = rule;
    else delete out[scope];
  }
  const overrides = normalizeStickerCollectOverrides(own(out, 'sessionOverrides'), { onWarning });
  if (Object.keys(overrides).length) out.sessionOverrides = overrides;
  else delete out.sessionOverrides;
  return out;
}

// 磁盘旧预设和新快照统一清洗，只修改副本；旧版未指定类别仍沿用应用前的值。
export function sanitizeStickerPreset(snapshot) {
  if (!isRecord(snapshot)) return null;
  const out = structuredClone(snapshot);
  const v2 = out.socialV2;
  if (isRecord(v2)) {
    delete v2.customPreset;
    delete v2.customPresets;
    delete v2.activePreset;
    if (isRecord(v2.sticker?.collect)) {
      delete v2.sticker.collect.sessionOverrides;
      delete v2.sticker.collect.sessionOverridePatch;
    }
  }
  return out;
}

// API 对限额严格校验。画质等历史字段仍由配置路由按原有规则处理。
function strictRule(value) {
  if (!isPlainObject(value)) return null;
  const rule = normalizeStickerCollectRule(value);
  return rule && Object.keys(rule).length === Object.keys(value).length ? rule : null;
}

export function applyStickerCollectConfigPatch(raw, prev, { maxSessionOverrides = MAX_SESSION_OVERRIDES } = {}) {
  const bad = error => ({ ok: false, status: 400, error });
  if (!isPlainObject(raw) || Object.keys(raw).some(k => FORBIDDEN_KEYS.has(k))) return bad('收藏配置非法');
  const fields = normalizeStickerCollectRule(raw);
  for (const k of ['enabled', ...Object.keys(STICKER_COLLECT_LIMIT_BOUNDS)]) {
    if (Object.hasOwn(raw, k) && !Object.hasOwn(fields ?? {}, k)) return bad('收藏参数非法：' + k);
  }
  for (const scope of scopes) {
    if (Object.hasOwn(raw, scope) && raw[scope] !== null && !strictRule(raw[scope])) {
      return bad('收藏覆盖必须为非空有效规则或 null：' + scope);
    }
  }

  const patch = Object.hasOwn(raw, 'sessionOverridePatch');
  const full = Object.hasOwn(raw, 'sessionOverrides');
  if (patch && full) return bad('不能同时提交会话整表和增量');
  const update = { ...raw };
  if (patch || full) {
    const input = patch ? raw.sessionOverridePatch : raw.sessionOverrides;
    if (!(full && input === null) && !isPlainObject(input)) return bad('会话覆盖必须为对象');
    const entries = Object.entries(input ?? {});
    if (patch && entries.length !== 1) return bad('每次只能修改一个会话');
    const map = patch ? normalizeStickerCollectOverrides(own(prev, 'sessionOverrides')) : {};
    for (const [rawKey, value] of entries) {
      const key = sessionKey(rawKey);
      if (!key) return bad('会话键必须包含 qq 或 wechat 平台和有效正整数 ID');
      if (patch && value === null) {
        delete map[key];
        continue;
      }
      const exists = Object.hasOwn(map, key);
      if (full && exists) return bad('会话键归一化后重复');
      if (!exists && Object.keys(map).length >= maxSessionOverrides) return bad('会话覆盖数量已达到上限 ' + maxSessionOverrides);
      const rule = strictRule(value);
      if (!rule) return bad('会话覆盖必须为非空有效规则');
      map[key] = rule;
    }
    update.sessionOverrides = map;
  }
  return { ok: true, collect: normalizeStickerCollectConfig(update, prev) };
}

export function resolveStickerCollectPolicy(collectCfg = {}, {
  key = '', isPrivate, isOwner = false,
} = {}) {
  const policy = { ...normalizeStickerCollectRule(collectCfg, { allowPartial: false }), source: 'global' };
  function apply(raw, source) {
    const rule = normalizeStickerCollectRule(raw);
    if (rule) Object.assign(policy, rule, { source });
  }
  const parsed = parsePlatformKey(key);
  const privateChat = isPrivate ?? (parsed?.kind === 'private');
  const scope = privateChat ? 'private' : 'group';
  apply(own(collectCfg, scope), scope);
  if (privateChat && isOwner) apply(own(collectCfg, 'ownerPrivate'), 'ownerPrivate');
  const map = own(collectCfg, 'sessionOverrides');
  if (parsed?.explicit && isRecord(map)) apply(own(map, parsed.key), 'session');
  return policy;
}

export function evaluateStickerCollectAccess({
  cfg, key, isPrivate, isOwner, stickerEnabled, v2ToolEnabled, botPermissions, actorRole = 'autonomous', groupId,
}) {
  const sticker = cfg?.socialV2?.sticker;
  const enabled = typeof stickerEnabled === 'function' ? stickerEnabled() : stickerEnabled ?? (sticker?.enabled !== false);
  const tool = typeof v2ToolEnabled === 'function' ? v2ToolEnabled('collectSticker')
    : v2ToolEnabled ?? (cfg?.socialV2?.tools?.collectSticker !== false);
  let error = !enabled ? '表情包体系已关闭' : !tool ? '工具未启用：qq_collect_sticker' : '';
  if (!error && typeof botPermissions?.evaluate === 'function') {
    const parsed = parsePlatformKey(key);
    const perm = botPermissions.evaluate({
      action: 'collectSticker', actorRole, sessionKey: key, commit: false,
      groupId: parsed?.kind === 'group' ? groupId || parsed.id : '',
    });
    if (!perm?.allowed) error = perm?.reason || '权限矩阵禁止收藏表情';
  }
  const policy = resolveStickerCollectPolicy(sticker?.collect, { key, isPrivate, isOwner });
  if (!policy.enabled && !error) error = 'AI 收藏表情功能已在当前会话关闭';
  return { collectAllowed: !error, policy, error };
}

const validTime = t => Number.isFinite(t) && t > 0;

export function resolveLastWakeAt(st) {
  const wake = Array.isArray(st?.wakeTimes) && st.wakeTimes.findLast(validTime);
  return wake || Math.max(0, ...[st?.lastWakeAt, st?.wakeConfig?.lastWakeAt].filter(validTime));
}

export function resolveTurnId(st) {
  if (Array.isArray(st?.wakeTimes)) {
    for (let i = st.wakeTimes.length - 1; i >= 0; i -= 1) {
      if (validTime(st.wakeTimes[i])) return `${st.wakeTimes[i]}#${i}`;
    }
  }
  const fallback = Math.max(0, ...[st?.lastWakeAt, st?.wakeConfig?.lastWakeAt].filter(validTime));
  return fallback ? `fallback:${fallback}` : '';
}

export function normalizeStickerCollectTimes(times) {
  return Array.isArray(times)
    ? times.filter(validTime).sort((a, b) => a - b).slice(-STICKER_COLLECT_LIMIT_BOUNDS.maxPerHour.max)
    : [];
}

// 在途上传和轮次归属只绑定原会话对象；同毫秒请求各自持有独立 token，并按轮次标识隔离单轮额度。
const pendingByState = new WeakMap();
const committedByState = new WeakMap();

function buildQuotaRecords(st, pending) {
  const persisted = normalizeStickerCollectTimes(st.stickerCollectTimes);
  const pool = [...(committedByState.get(st) ?? [])];
  const records = persisted.map((ts) => {
    const idx = pool.findIndex((entry) => entry.ts === ts);
    return idx >= 0 ? pool.splice(idx, 1)[0] : { ts, turnId: null };
  });
  for (const token of pending) records.push({ ts: token.ts, turnId: token.turnId });
  return records;
}

export function reserveStickerCollectQuota({ st, policy, isAgentCall, now = Date.now(), turnId } = {}) {
  if (policy.enabled === false) return { ok: false, status: 403, error: 'AI 收藏表情功能已在当前会话关闭' };
  if (!isAgentCall) return { ok: true, commit() {}, release() {} };
  const pending = pendingByState.get(st) ?? new Set();
  const wake = resolveLastWakeAt(st);
  const activeTurnId = turnId != null && turnId !== '' ? String(turnId) : resolveTurnId(st);
  const records = buildQuotaRecords(st, pending);
  const quota = checkStickerCollectQuota(policy, { now, lastWakeAt: wake, turnId: activeTurnId, records });
  if (!quota.ok) return quota;
  const token = { ts: now, turnId: activeTurnId || 'unscoped' };
  pending.add(token);
  pendingByState.set(st, pending);
  return {
    ok: true,
    commit({ deduplicated, isStateActive } = {}) {
      if (!pending.delete(token) || deduplicated || isStateActive === false) return { recorded: false };
      const history = Array.isArray(st.stickerCollectTimes) ? st.stickerCollectTimes : [];
      st.stickerCollectTimes = normalizeStickerCollectTimes([...history, token.ts]);
      const committed = [...(committedByState.get(st) ?? []), { ts: token.ts, turnId: token.turnId }]
        .filter((e) => validTime(e.ts))
        .sort((a, b) => a.ts - b.ts)
        .slice(-STICKER_COLLECT_LIMIT_BOUNDS.maxPerHour.max);
      committedByState.set(st, committed);
      return { recorded: true };
    },
    release() { pending.delete(token); },
  };
}

export function checkStickerCollectQuota(policy, {
  isAgentCall = true, stickerCollectTimes = [], lastWakeAt = 0, now = Date.now(), turnId = '', records = null,
} = {}) {
  if (policy.enabled === false) return { ok: false, status: 403, error: 'AI 收藏表情功能已在当前会话关闭' };
  if (!isAgentCall) return { ok: true };
  const { maxPerTurn, maxPerMinute, maxPerHour } = policy;
  const wake = Number(lastWakeAt);
  const items = Array.isArray(records)
    ? records
    : (Array.isArray(stickerCollectTimes) ? stickerCollectTimes : []).map((ts) => ({ ts, turnId: null }));
  if (maxPerTurn > 0 && (turnId || wake > 0)) {
    const turnCount = items.filter((e) => (
      turnId && e.turnId != null ? e.turnId === turnId : (wake > 0 && e.ts >= wake)
    )).length;
    if (turnCount >= maxPerTurn) {
      return { ok: false, status: 429, error: `本轮最多收藏 ${maxPerTurn} 张表情，请下一轮再偷图` };
    }
  }
  if (maxPerMinute > 0 && items.filter((e) => now - e.ts < 60000).length >= maxPerMinute) {
    return { ok: false, status: 429, error: `收藏表情太频繁了（每分钟上限 ${maxPerMinute} 张），请过一会儿再偷图` };
  }
  if (maxPerHour > 0 && items.filter((e) => now - e.ts < 3_600_000).length >= maxPerHour) {
    return { ok: false, status: 429, error: `收藏表情太频繁了（每小时上限 ${maxPerHour} 张），请过一会儿再偷图` };
  }
  return { ok: true };
}

const isImage = kind => ['image', 'sticker', 'face'].includes(kind);

export function extractUnreadStickerImageIds(unreadMessages) {
  return [...new Set(
    (Array.isArray(unreadMessages) ? unreadMessages : [])
      .filter((m) => m && !m.isSelf && m.messageId && (
        (Array.isArray(m.media) && m.media.some((x) => isImage(x?.kind) || isImage(x?.type)))
        || /\[(?:图片|动画表情|表情)\]/.test([m.text, m.plain].join(' '))
      ))
      .map((m) => String(m.messageId)),
  )];
}

// 仅定位由系统拼入的两个片段，倒序记录位置，切换后端时不检索或替换聊天正文。
export function nativeCollectHints(start, stickerLine, block, hint) {
  const spans = [];
  if (hint) spans.push({ start: start + block.length - hint.length, text: hint });
  if (stickerLine.startsWith('【表情包策略')) {
    const line = stickerLine.split('\n').find(s => s.startsWith('- 偷图与学习：'));
    if (line) spans.push({ start: start + stickerLine.indexOf(line), text: line + '\n' });
  }
  return spans;
}

export function stripNativeCollectHints(prompt, spans = []) {
  for (const { start, text } of spans) {
    if (start >= 0 && prompt.startsWith(text, start)) prompt = prompt.slice(0, start) + prompt.slice(start + text.length);
  }
  return prompt;
}

export function buildStickerCollectTurnHint({
  collectCfg, canStealSticker, allowStealHint, unreadMessages, key, isPrivate, isOwner,
  policy = resolveStickerCollectPolicy(collectCfg, { key, isPrivate, isOwner }), imageIds,
} = {}) {
  if (!canStealSticker || !allowStealHint || !policy.enabled) return '';
  const unreadImgIds = imageIds ?? extractUnreadStickerImageIds(unreadMessages);
  if (!unreadImgIds.length) return '';
  const maxHintIds = policy.maxPerTurn === 0 ? 20 : Math.min(20, Math.max(2, policy.maxPerTurn));
  const ids = unreadImgIds.slice(-maxHintIds);
  const limit = policy.maxPerTurn === 0
    ? '单轮张数不限，对方连发多图时可按需连续调用多次收藏'
    : policy.maxPerTurn > 1
      ? `单轮最多偷 ${policy.maxPerTurn} 张，对方连发多图时可在一轮内连续收藏`
      : '单轮最多偷 1 张';
  return `【偷图小提醒】本轮对方发了图片/表情（messageId=${ids.join(', ')}）：用 qq_get_message_images 看完后，如果觉得搞笑、魔性或有梗，非常鼓励顺手调用 qq_collect_sticker(key, messageId, token, remark, tags) 偷进表情库，以后聊天用 qq_send_sticker 反杀/玩梗（挑真正好玩的偷，普通截图/二维码/广告不偷，${limit}）。\n\n`;
}
