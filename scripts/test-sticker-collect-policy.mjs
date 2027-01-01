import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { assembleConsoleTemplate } from '../src/console-template-assembler.js';
import { readConsoleViewSource } from './helpers/console-view-vm.mjs';
import { runInNewContext } from 'node:vm';
import {
  MAX_SESSION_OVERRIDES, STICKER_COLLECT_LIMIT_BOUNDS, FORBIDDEN_KEYS,
  normalizeStickerCollectRule, normalizeStickerCollectOverrides, normalizeStickerCollectConfig,
  applyStickerCollectConfigPatch, normalizeStickerCollectTimes, reserveStickerCollectQuota,
  resolveLastWakeAt, extractUnreadStickerImageIds, evaluateStickerCollectAccess,
  resolveStickerCollectPolicy, checkStickerCollectQuota, buildStickerCollectTurnHint,
} from '../src/sticker-collect-policy.js';
import { createBotPermissionsManager } from '../src/bot-permissions.js';
import { createSocialV2Persistence } from '../src/bridge/social-v2-persistence.js';
import { createConfigAndTokenGuard } from '../src/bridge/config-and-token-guard.js';
import { createSocialV2CoreRoutes } from '../src/routes/social-v2-core.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildStickerStrategyHint } from '../src/sticker-lib.js';
import { createSocialV2MediaRoutes } from '../src/routes/social-v2-media.js';
import { createSocialV2WakeAndWaitRoutes } from '../src/routes/social-v2-wake-and-wait.js';

const defaults = { enabled: true, maxPerTurn: 1, maxPerMinute: 2, maxPerHour: 10 };
const owner = { key: 'wechat:private:7', isPrivate: true, isOwner: true };
const quality = {
  maxBytes: 2_000_001, gifMaxBytes: 3_000_002, maxEdge: 2400, gifMaxEdge: 720,
  shareAcrossGroups: true, maxRemarkChars: 42,
};

test('partial rules omit missing and invalid fields, full rules supply defaults', () => {
  for (const value of [-1, '-0', '0x10', '1e2', '.5', '1.', undefined, null, '', '   ', true, false, [], [null], [1], {}, NaN, Infinity, 'bad', { toString: null }]) {
    const raw = { enabled: 'false', maxPerTurn: value, maxPerMinute: value, maxPerHour: value };
    assert.equal(normalizeStickerCollectRule(raw), null);
    assert.deepEqual(normalizeStickerCollectRule(raw, { allowPartial: false }), defaults);
  }
  assert.equal(normalizeStickerCollectRule(null), null);
  assert.equal(normalizeStickerCollectRule(Object.create({ enabled: false })), null);
  assert.deepEqual(normalizeStickerCollectRule({ enabled: false, maxPerTurn: '2.5', extra: 7 }),
    { enabled: false, maxPerTurn: 3 });
  assert.deepEqual(resolveStickerCollectPolicy(), { ...defaults, source: 'global' });
});

test('all three limits round, clamp and accept unlimited zero', () => {
  for (const [key, max] of Object.entries({ maxPerTurn: 30, maxPerMinute: 120, maxPerHour: 1000 })) {
    assert.deepEqual(STICKER_COLLECT_LIMIT_BOUNDS[key], { min: 0, max, fallback: defaults[key] });
    for (const [input, expected] of [[-0, 0], ['00.00', 0], [0.1, 1], ['0.' + '0'.repeat(330) + '1', 1], ['0', 0], ['4.4', 4], [9.5, 10], [max + 1, max]]) {
      assert.deepEqual(normalizeStickerCollectRule({ [key]: input }), { [key]: expected });
    }
  }
});

test('session map canonicalizes valid entries and keeps historical excess after filtering', () => {
  const raw = {
    bad: { enabled: true }, 'qq:group:0': { enabled: false }, 'private:2': {}, 'group:3': null,
    'QQ:GROUP:001': { maxPerTurn: 2 }, 'qq:group:1': { maxPerHour: 11 },
    ' WeChat:private:07 ': { enabled: false, maxBytes: 42 },
  };
  assert.deepEqual(normalizeStickerCollectOverrides(raw), {
    'qq:group:1': { maxPerHour: 11 }, [owner.key]: { enabled: false },
  });
  for (let i = 1; i <= 105; i++) raw['wechat:group:' + i] = { maxPerTurn: 0 };
  const map = normalizeStickerCollectOverrides(raw);
  assert.equal(MAX_SESSION_OVERRIDES, 100);
  assert.equal(Object.keys(map).length, 107);
  assert.deepEqual(map['wechat:group:105'], { maxPerTurn: 0 });
  assert.equal(map['group:99'], undefined);
  assert.deepEqual(normalizeStickerCollectOverrides([]), {});
});

test('reject prototype keys before and after canonicalization and ignore inherited entries', () => {
  const blocked = ['__proto__', 'constructor', 'prototype'];
  assert.deepEqual(FORBIDDEN_KEYS, new Set(blocked));
  const raw = Object.fromEntries(blocked.map(k => [k, { enabled: false }]));
  const canonicalKey = k => blocked.includes(k) ? 'group:1' : k.slice(1);
  for (const k of blocked) raw['!' + k] = { enabled: false };
  raw['!private:1'] = { enabled: true };
  const out = normalizeStickerCollectOverrides(raw, { canonicalKey });
  assert.deepEqual(out, {});
  assert.equal(Object.getPrototypeOf(out), Object.prototype);
  const sessionOverrides = Object.create({ [owner.key]: { enabled: false }, 'private:7': { enabled: false } });
  assert.equal(resolveStickerCollectPolicy({ sessionOverrides }, owner).source, 'global');
});

test('config patches preserve quality and omitted overrides, replace supplied scopes, and clear empty maps', () => {
  const prev = {
    ...quality, enabled: false, maxPerHour: 40, group: { maxPerTurn: 5, enabled: true },
    private: { maxPerMinute: 999 }, ownerPrivate: { maxPerTurn: 0 },
    sessionOverrides: { 'QQ:GROUP:02': { maxPerTurn: 200 } },
  };
  const patch = { enabled: 1, maxPerHour: 'bad', maxPerTurn: '', group: { maxPerMinute: 0 } };
  const merged = normalizeStickerCollectConfig(patch, prev);
  assert.deepEqual(merged, {
    ...quality, enabled: false, maxPerTurn: 1, maxPerHour: 40, group: { maxPerMinute: 0 },
    private: { maxPerMinute: 120 }, ownerPrivate: { maxPerTurn: 0 },
    sessionOverrides: { 'qq:group:2': { maxPerTurn: 30 } },
  });
  for (const empty of [null, {}, { invalid: true }]) {
    const clear = { group: empty, private: empty, ownerPrivate: empty, sessionOverrides: empty };
    assert.deepEqual(normalizeStickerCollectConfig(clear, prev), { ...quality, enabled: false, maxPerHour: 40 });
  }
  assert.equal(prev.private.maxPerMinute, 999);
});

test('group, private, owner and session override only valid fields in order', () => {
  const cfg = {
    enabled: false, maxPerHour: 80, group: { maxPerTurn: 6 }, private: { maxPerMinute: 9 },
    ownerPrivate: { enabled: true, maxPerTurn: 0 }, sessionOverrides: { [owner.key]: { maxPerMinute: 0 } },
  };
  assert.deepEqual(resolveStickerCollectPolicy(cfg, { isOwner: true }),
    { enabled: false, maxPerTurn: 6, maxPerMinute: 2, maxPerHour: 80, source: 'group' });
  assert.deepEqual(resolveStickerCollectPolicy(cfg, { isPrivate: true }),
    { enabled: false, maxPerTurn: 1, maxPerMinute: 9, maxPerHour: 80, source: 'private' });
  assert.deepEqual(resolveStickerCollectPolicy(cfg, { ...owner, key: 'qq:private:7' }),
    { enabled: true, maxPerTurn: 0, maxPerMinute: 9, maxPerHour: 80, source: 'ownerPrivate' });
  assert.deepEqual(resolveStickerCollectPolicy(cfg, owner),
    { enabled: true, maxPerTurn: 0, maxPerMinute: 0, maxPerHour: 80, source: 'session' });
});

test('bare rules never match another platform or a supplied alias', () => {
  const sessionOverrides = { 'private:7': { enabled: false }, [owner.key]: { maxPerTurn: 'bad' } };
  const cfg = { private: { maxPerHour: 0 }, sessionOverrides };
  assert.deepEqual(resolveStickerCollectPolicy(cfg, owner), { ...defaults, maxPerHour: 0, source: 'private' });
  assert.equal(resolveStickerCollectPolicy(cfg, { key: 'qq:private:007' }).enabled, true);
  const canonicalKey = () => 'private:7';
  assert.equal(resolveStickerCollectPolicy(cfg, { ...owner, canonicalKey }).enabled, true);
});

test('quota checks include wake time, exclude expired windows and report turn before minute before hour', () => {
  const now = 5_000_000;
  const policy = { ...defaults, maxPerMinute: 1, maxPerHour: 1 };
  const check = (age, lastWakeAt = 0) => checkStickerCollectQuota(policy, { now, lastWakeAt, stickerCollectTimes: [now - age] });
  assert.deepEqual(check(100, String(now - 100)), { ok: false, status: 429, error: '本轮最多收藏 1 张表情，请下一轮再偷图' });
  assert.deepEqual(check(59999, now), { ok: false, status: 429, error: '收藏表情太频繁了（每分钟上限 1 张），请过一会儿再偷图' });
  assert.deepEqual(check(60000), { ok: false, status: 429, error: '收藏表情太频繁了（每小时上限 1 张），请过一会儿再偷图' });
  assert.equal(check(3_599_999).status, 429);
  assert.deepEqual(check(3_600_000), { ok: true });
  assert.deepEqual(checkStickerCollectQuota(defaults, { now, stickerCollectTimes: [now] }), { ok: true });
});

test('disabled blocks both callers, admins bypass throttles and zero disables each quota', () => {
  const full = { now: 5000, lastWakeAt: 1, stickerCollectTimes: Array(20).fill(4000) };
  for (const isAgentCall of [true, false]) {
    assert.deepEqual(checkStickerCollectQuota({ enabled: false }, { ...full, isAgentCall }),
      { ok: false, status: 403, error: 'AI 收藏表情功能已在当前会话关闭' });
  }
  assert.deepEqual(checkStickerCollectQuota(defaults, { ...full, isAgentCall: false }), { ok: true });
  assert.deepEqual(checkStickerCollectQuota({ maxPerTurn: 0, maxPerMinute: 0, maxPerHour: 0 }, full), { ok: true });
});

const images = Array.from({ length: 25 }, (_, i) => ({ messageId: i + 1, text: '[图片]' }));
const hint = options => buildStickerCollectTurnHint({ canStealSticker: true, allowStealHint: true, unreadMessages: images, ...options });

test('hint skips disabled tools, hidden hints, disabled sessions and non-image or self messages', () => {
  assert.equal(hint({ canStealSticker: false }), '');
  assert.equal(hint({ allowStealHint: false }), '');
  assert.equal(hint({ ...owner, collectCfg: { sessionOverrides: { [owner.key]: { enabled: false } } } }), '');
  assert.equal(hint({ unreadMessages: [null, { text: '[图片]' }, { messageId: 1 }, { ...images[1], isSelf: true }] }), '');
});

test('hint uses unique image IDs, effective owner/session limits and a 2 to 20 ID window', () => {
  assert.match(hint(), /^【偷图小提醒】.*messageId=24, 25）.*单轮最多偷 1 张）。\n\n$/);
  const collectCfg = { enabled: false, ownerPrivate: { enabled: true, maxPerTurn: 3 } };
  const unreadMessages = [images[0], { messageId: 2, plain: '[表情]' }, { messageId: 3, text: '[动画表情]' },
    { messageId: 4, media: [{ kind: 'image' }] }, { messageId: '2', text: '[图片]' }];
  assert.match(hint({ ...owner, unreadMessages, collectCfg }), /messageId=2, 3, 4）.*单轮最多偷 3 张，对方连发多图时可在一轮内连续收藏/);
  for (const maxPerTurn of [0, 30]) {
    const line = hint({ ...owner, collectCfg: { ...collectCfg, sessionOverrides: { [owner.key]: { maxPerTurn } } } });
    assert.equal(line.match(/messageId=([^）]+)/)[1], images.slice(-20).map(m => m.messageId).join(', '));
    assert.match(line, maxPerTurn ? /单轮最多偷 30 张/ : /单轮张数不限，对方连发多图时可按需连续调用多次收藏/);
    assert.doesNotMatch(line, /顺手调一次/);
  }
  assert.match(buildStickerStrategyHint(), /单轮收藏上限以本轮【偷图小提醒】及当前会话限额配置为准，未特别说明时默认每轮最多 1 张/);
});

async function post(route, path, body, headers = {}) {
  let response;
  const handled = await route({ method: 'POST', headers }, {}, new URL(path, 'http://localhost/api/socialV2/'), {
    readBody: async () => body,
    sendJson: (data, status = 200) => { response = { status, data }; },
  });
  assert.equal(handled, true);
  return response;
}

test('config POST saves canonical overrides, preserves quality on policy edits and clears overrides on disk and live', async () => {
  let disk = {};
  const cfg = { socialV2: { sticker: { collect: { ...quality } } } };
  const route = createSocialV2WakeAndWaitRoutes({
    ROOT: process.cwd(), cfg, socialV2: { conversations: new Map() },
    canonicalV2Key: k => k === 'alias' ? owner.key : k,
    readConfigObject: () => structuredClone(disk),
    atomicWriteJson: (_, value) => { disk = structuredClone(value); },
    refreshAllDefaultWakeConfigsV2() {}, syncProactiveTimersV2() {}, log() {},
  });
  async function save(collect) {
    const { status, data } = await post(route, 'config', { sticker: { collect } });
    assert.equal(status, 200);
    assert.equal(data.ok, true);
    assert.deepEqual(data.config.sticker.collect, disk.socialV2.sticker.collect);
    assert.deepEqual(cfg.socialV2.sticker.collect, disk.socialV2.sticker.collect);
    return data.config.sticker.collect;
  }
  const saved = await save({
    enabled: false, maxPerTurn: 40, maxPerMinute: 130, maxPerHour: 2000,
    group: { maxPerTurn: '6.7' }, private: { enabled: false }, ownerPrivate: { enabled: true },
    sessionOverrides: { 'WeChat:private:07': { maxPerHour: 0 } },
  });
  assert.deepEqual(saved, {
    ...quality, enabled: false, maxPerTurn: 30, maxPerMinute: 120, maxPerHour: 1000,
    group: { maxPerTurn: 7 }, private: { enabled: false }, ownerPrivate: { enabled: true },
    sessionOverrides: { [owner.key]: { maxPerHour: 0 } },
  });
  assert.deepEqual(await save({ maxRemarkChars: 9.6, shareAcrossGroups: 'true', maxEdge: 20 }),
    { ...saved, maxRemarkChars: 10, shareAcrossGroups: false, maxEdge: 128 });
  const cleared = await save({ group: null, private: null, ownerPrivate: null, sessionOverrides: null });
  for (const k of ['group', 'private', 'ownerPrivate', 'sessionOverrides']) assert.equal(Object.hasOwn(cleared, k), false);
});

function mediaFixture(collect, st, collectStickerV2 = async () => ({ emojiId: 'ok' })) {
  const route = createSocialV2MediaRoutes({
    cfg: { socialV2: { sticker: { collect } } }, getSocialV2State: () => st,
    stickerEnabled: () => true, agentTokenOk: () => true, v2SessionAllowed: () => true, v2ToolEnabled: () => true,
    isOwnerChatSessionKey: key => key === owner.key, resolveSessionPlatform: k => ({ ok: true, platform: 'wechat', key: 'wechat:' + k }),
    collectStickerV2, saveSocialV2State() {}, log() {}, appendActivity() {},
  });
  return (key = owner.key, agent = true) => post(route, 'collect-sticker', { key, messageId: '42' }, agent ? { 'x-agent-token': 'test' } : {});
}

test('collect POST resolves the platform and owner, rejects disabled admins, and only counts agent requests', async () => {
  const st = { wakeConfig: { lastWakeAt: Date.now() - 100 } };
  const cfg = { enabled: false, ownerPrivate: { enabled: true }, sessionOverrides: { [owner.key]: { maxPerTurn: 1 } } };
  const collect = mediaFixture(cfg, st);
  assert.equal((await collect('qq:private:7')).status, 403);
  assert.equal((await collect('group:2', false)).status, 403);
  assert.equal((await collect('private:7')).status, 200);
  assert.equal((await collect(owner.key, false)).status, 200);
  assert.equal(st.stickerCollectTimes.length, 1);
  assert.equal((await collect()).status, 429);
  cfg.sessionOverrides[owner.key].enabled = false;
  assert.equal((await collect('private:7')).status, 403);
});

test('collect POST reserves before awaiting upload, refunds duplicates and failures, and uses the newest wake', async () => {
  const now = Date.now();
  const st = { lastWakeAt: now - 3000, wakeTimes: [now - 2000, now - 500], stickerCollectTimes: [now - 1000] };
  const pending = Promise.withResolvers();
  const started = Promise.withResolvers();
  let attempts = 0;
  const collect = mediaFixture({ maxPerMinute: 0 }, st, async () => {
    attempts++;
    if (attempts === 1) { started.resolve(); return pending.promise; }
    if (attempts === 2) throw new Error('upload failed');
    return { emojiId: 'saved' };
  });
  const first = collect();
  await started.promise;
  assert.equal((await collect()).status, 429);
  pending.resolve({ deduplicated: true, emojiId: 'existing' });
  assert.equal((await first).data.deduplicated, true);
  assert.deepEqual(st.stickerCollectTimes, [now - 1000]);
  assert.equal((await collect()).status, 500);
  assert.deepEqual(st.stickerCollectTimes, [now - 1000]);
  assert.equal((await collect()).status, 200);
  assert.equal((await collect()).status, 429);
  // A failed wake bumps lastWakeAt but rolls back wakeTimes; turn quota must NOT reset.
  st.lastWakeAt = Date.now() + 5000;
  assert.equal((await collect()).status, 429);
  assert.equal(attempts, 3);
});

test('collect POST enforces group minute limits and retains up to 1000 hourly slots', async () => {
  const st = { stickerCollectTimes: [Date.now()] };
  const collect = mediaFixture({ group: { maxPerMinute: 1, maxPerHour: 1000 } }, st);
  const minute = await collect('qq:group:1');
  assert.equal(minute.status, 429);
  assert.match(minute.data.error, /每分钟上限 1 张/);
  st.stickerCollectTimes = Array(999).fill(Date.now() - 90000);
  assert.equal((await collect('qq:group:1')).status, 200);
  assert.equal(st.stickerCollectTimes.length, 1000);
  st.stickerCollectTimes[999] -= 90000;
  const hour = await collect('qq:group:1');
  assert.equal(hour.status, 429);
  assert.match(hour.data.error, /每小时上限 1000 张/);
  st.stickerCollectTimes[0] = Date.now() - 3_600_001;
  assert.equal((await collect('qq:group:1')).status, 200);
  assert.equal(st.stickerCollectTimes.length, 1000);
  assert.ok(st.stickerCollectTimes[0] > Date.now() - 3_600_000);
});

const studioHtml = assembleConsoleTemplate(new URL('../public/partials/05-persona-studio.html', import.meta.url));
const p11View = readConsoleViewSource('studio-and-shared-ops');
const p11Start = p11View.indexOf('(function initMediaAndArchiveSettingsUi()');
assert.ok(p11Start >= 0);
const p11Source = p11View.slice(p11Start, p11View.indexOf('})();', p11Start) + 5);
const p11Prefix = 'stickerCollectLimit';
const p11Key = 'qq:group:101';
const p11Other = 'qq:private:202';
const p11Fields = ['Enabled', 'Turn', 'Min', 'Hour'];
const p11Defaults = { enabled: true, maxPerTurn: 1, maxPerMinute: 2, maxPerHour: 10 };

function createP11Ui(collect = {}, withList = false) {
  const elements = {};
  const posts = [];
  const window = {};
  const document = {
    readyState: 'loading',
    addEventListener(event, handler) { this[event] = handler; },
    getElementById(id) {
      return elements[id] ??= {
        value: '', textContent: '', className: '', disabled: false, checked: true,
        addEventListener(event, handler) { this[event] = handler; },
      };
    },
  };
  const el = suffix => document.getElementById(p11Prefix + suffix);
  const ui = {
    elements, el, posts, document,
    getConfig: async () => ({ ok: true, config: { sticker: { collect } } }),
    postConfig: async body => {
      const res = applyStickerCollectConfigPatch(body.sticker.collect, collect);
      if (!res.ok) return res;
      collect = res.collect;
      return ui.getConfig();
    },
    load: () => window.loadMediaAndStickerQualityConfig(),
    save: () => el('SaveBtn').click(),
    clear: () => el('ClearBtn').click(),
    scope(value) { el('Scope').value = value; el('Scope').change(); },
    key(value) { el('Key').value = value; el('Key').input(); },
    fill(...values) { values.forEach((v, i) => { el(p11Fields[i]).value = v; }); },
    values: () => p11Fields.map(k => el(k).value),
    summary: () => el('Summary').textContent,
    expectPost(expected) {
      assert.deepEqual(posts.at(-1), { sticker: { collect: expected } });
    },
  };
  const api = async (url, method = 'GET', body) => {
    if (url === '/api/socialV2/generated-image-archive/status') return { ok: true };
    assert.equal(url, '/api/socialV2/config');
    if (method === 'GET') return ui.getConfig();
    assert.equal(method, 'POST');
    posts.push(structuredClone(body));
    return ui.postConfig(structuredClone(body));
  };
  const context = { document, window, api };
  if (withList) {
    ui.options = [];
    context.Option = class { constructor(text, value = text) { this.value = value; } };
    el('Keys').replaceChildren = () => { ui.options.length = 0; };
    el('Keys').append = option => ui.options.push(option.value);
  }
  el('Enabled').options = [{ value: 'inherit' }, { value: 'on' }, { value: 'off' }];
  runInNewContext(p11Source, context);
  return ui;
}

test('P0011 markup places an inert limits panel immediately after sticker quality', () => {
  const html = studioHtml;
  assert.doesNotMatch(html, /<script\b/i);
  const ops = html.indexOf('id="section-sticker-ops"');
  const quality = html.indexOf('id="stickerCollectQualityBox"', ops);
  const start = html.indexOf('<details id="stickerCollectLimitsBox"', quality);
  const end = html.indexOf('</details>', start);
  assert.ok(ops >= 0 && quality > ops && start > quality && end < html.indexOf('</section>', quality));
  const panel = html.slice(start, end);
  for (const part of ['Scope', 'Key', 'Keys', ...p11Fields, 'SaveBtn', 'ClearBtn', 'Msg', 'Summary']) {
    assert.equal(panel.split('id="' + p11Prefix + part + '"').length, 2, part);
  }
  for (const [part, max] of [['Turn', 30], ['Min', 120], ['Hour', 1000]]) {
    const tag = panel.match(new RegExp('<input[^>]*id="' + p11Prefix + part + '"[^>]*>'))[0];
    for (const attr of ['type="number"', 'min="0"', 'step="any"', 'max="' + max + '"']) assert.ok(tag.includes(attr));
  }
  assert.deepEqual([...panel.matchAll(/<option value="([^"]+)"/g)].map(m => m[1]),
    ['global', 'group', 'private', 'ownerPrivate', 'session', 'inherit', 'on', 'off']);
});

test('P0011 global defaults, integer bounds, unlimited zero and authoritative echo', async () => {
  const ui = createP11Ui({ maxEdge: 1800, group: { enabled: false } });
  assert.ok(ui.el('SaveBtn').disabled && ui.el('ClearBtn').disabled);
  await ui.load();
  assert.deepEqual(ui.values(), ['on', '1', '2', '10']);
  assert.ok(ui.el('Key').hidden && ui.el('ClearBtn').disabled);
  assert.ok(ui.el('Enabled').options[0].disabled);
  ui.el('ClearBtn').disabled = false;
  await ui.clear();
  ui.fill('inherit', '', '', '');
  await ui.save();
  assert.equal(ui.posts.length, 0);
  assert.match(ui.el('Msg').textContent, /不可继承/);
  ui.fill('on', '', '', '');
  await ui.save();
  ui.expectPost(p11Defaults);
  ui.fill('off', '36', '0', '999.6');
  ui.postConfig = async () => ({ ok: true, config: { sticker: { collect: {
    enabled: false, maxPerTurn: 30, maxPerMinute: 0, maxPerHour: 500, group: { enabled: false },
  } } } });
  await ui.save();
  ui.expectPost({ enabled: false, maxPerTurn: 30, maxPerMinute: 0, maxPerHour: 1000 });
  assert.deepEqual(ui.values(), ['off', '30', '0', '500']);
  assert.match(ui.summary(), /全局.*禁止.*单轮30.*每分不限.*每时500.*群聊.*禁止/);
});

for (const scope of ['group', 'private', 'ownerPrivate']) {
  test('P0011 ' + scope + ' hydrates partial fields, omits inherited values and clears to null', async () => {
    const ui = createP11Ui({ [scope]: { enabled: false, maxPerMinute: 0 } });
    await ui.load();
    ui.scope(scope);
    assert.deepEqual(ui.values(), ['off', '', '0', '']);
    assert.ok(ui.el('Key').hidden && !ui.el('ClearBtn').disabled);
    ui.fill('inherit', '0', '', '1004');
    await ui.save();
    ui.expectPost({ [scope]: { maxPerTurn: 0, maxPerHour: 1000 } });
    ui.fill('on', '', '130', '');
    await ui.save();
    ui.expectPost({ [scope]: { enabled: true, maxPerMinute: 120 } });
    await ui.clear();
    ui.expectPost({ [scope]: null });
    assert.deepEqual(ui.values(), ['inherit', '', '', '']);
    ui.fill('off');
    await ui.save();
    ui.expectPost({ [scope]: { enabled: false } });
    ui.fill('inherit');
    await ui.save();
    ui.expectPost({ [scope]: null });
    ui.scope('global');
    assert.ok(ui.el('ClearBtn').disabled);
    assert.deepEqual(ui.values(), ['on', '1', '2', '10']);
  });
}

test('P0011 session validation blocks both actions, including prototype keys and trailing junk', async () => {
  const ui = createP11Ui();
  await ui.load();
  ui.scope('session');
  assert.equal(ui.el('Key').hidden, false);
  for (const bad of ['', '  ', '__proto__', 'qq:group:', 'qq:group:0', 'group:-7', 'group:88', 'private:7', 'qq:private:' + String(Number.MAX_SAFE_INTEGER + 1), 'qq:private:3x', 'other:private:2', 'qq:group:1:2']) {
    ui.key(bad);
    for (const act of [ui.save, ui.clear]) {
      await act();
      assert.match(ui.el('Msg').className, /err/);
      assert.match(ui.el('Msg').textContent, /会话/);
      assert.equal(ui.posts.length, 0);
    }
  }
  for (const valid of ['wechat:private:42', 'QQ:GROUP:123']) {
    ui.key(' ' + valid + ' ');
    ui.fill('off');
    await ui.save();
    ui.expectPost({ sessionOverridePatch: { [valid.toLowerCase()]: { enabled: false } } });
    await ui.clear();
    ui.expectPost({ sessionOverridePatch: { [valid.toLowerCase()]: null } });
  }
});

test('P0011 sessions send one-key patches, show suggestions, and preserve siblings across edits', async () => {
  const initial = Object.freeze({ [p11Key]: { enabled: false }, [p11Other]: { maxPerHour: 10 } });
  const ui = createP11Ui({
    enabled: false, maxPerHour: 0, group: { enabled: true }, private: { maxPerTurn: 1 },
    ownerPrivate: { maxPerMinute: 5 }, sessionOverrides: initial,
  }, true);
  await ui.load();
  assert.deepEqual(ui.options, [p11Key, p11Other]);
  assert.match(ui.summary(), /全局.*禁止.*每时不限.*群聊.*允许.*私聊默认.*单轮1.*主人私聊.*每分5.*qq:group:101.*禁止/);
  ui.scope('session');
  ui.key(' ' + p11Key + ' ');
  assert.deepEqual(ui.values(), ['off', '', '', '']);
  ui.fill('inherit', '2.6', '0', '');
  const serverMap = { [p11Key]: { maxPerTurn: 2 }, [p11Other]: { maxPerHour: 42 } };
  const original = ui.postConfig;
  ui.postConfig = async () => original({ sticker: { collect: { sessionOverrides: serverMap } } });
  await ui.save();
  ui.expectPost({ sessionOverridePatch: { [p11Key]: { maxPerTurn: 3, maxPerMinute: 0 } } });
  assert.deepEqual(ui.values(), ['inherit', '2', '', '']);
  ui.postConfig = original;
  ui.fill('inherit', '', '', '');
  await ui.save();
  ui.expectPost({ sessionOverridePatch: { [p11Key]: null } });
  assert.deepEqual(ui.options, [p11Other]);
  assert.ok(!ui.summary().includes(p11Key));
  ui.key(p11Other);
  assert.deepEqual(ui.values(), ['inherit', '', '', '42']);
  await ui.clear();
  ui.expectPost({ sessionOverridePatch: { [p11Other]: null } });
  assert.deepEqual(ui.options, []);
  assert.deepEqual(ui.values(), ['inherit', '', '', '']);
  ui.scope('global');
  assert.deepEqual(ui.values(), ['off', '1', '2', '0']);
});

test('P0011 failed POST keeps edits and authoritative session state, with a shared save/clear lock', async () => {
  const ui = createP11Ui({ sessionOverrides: { [p11Key]: { maxPerHour: 7 } } });
  await ui.load();
  ui.scope('session');
  ui.key(p11Key);
  ui.fill('off', '0', '', '22');
  let finish;
  ui.postConfig = () => new Promise(resolve => { finish = resolve; });
  const pending = ui.save();
  for (const k of ['Scope', 'Key', ...p11Fields, 'SaveBtn', 'ClearBtn']) assert.equal(ui.el(k).disabled, true, k);
  let gets = 0;
  ui.getConfig = async () => { gets++; };
  await ui.load();
  assert.equal(gets, 0);
  assert.ok(ui.el('SaveBtn').disabled && ui.el('ClearBtn').disabled);
  await ui.clear();
  assert.equal(ui.posts.length, 1);
  finish({ ok: false, error: 'write refused' });
  await pending;
  assert.match(ui.el('Msg').textContent, /write refused/);
  assert.deepEqual(ui.values(), ['off', '0', '', '22']);
  assert.ok(!ui.el('SaveBtn').disabled && !ui.el('ClearBtn').disabled);
  ui.key(p11Other);
  ui.key(p11Key);
  assert.deepEqual(ui.values(), ['inherit', '', '', '7']);
});

for (const reject of [false, true]) {
  test('P0011 ' + (reject ? 'rejected' : 'unsuccessful') + ' reload preserves inputs and blocks all five actions', async () => {
    const ui = createP11Ui({ sessionOverrides: { [p11Key]: { enabled: true } } });
    const good = ui.getConfig;
    await ui.load();
    ui.scope('session');
    ui.key(p11Key);
    ui.fill('off', '2', '0', '25');
    ui.getConfig = async () => {
      if (reject) throw new Error('offline');
      return { ok: false, error: 'offline' };
    };
    await ui.load();
    assert.match(ui.el('Msg').textContent, /offline/);
    assert.match(ui.el('Msg').className, /err/);
    assert.equal(ui.el('Key').value, p11Key);
    assert.deepEqual(ui.values(), ['off', '2', '0', '25']);
    const buttons = [ui.el('SaveBtn'), ui.el('ClearBtn'), ui.elements.stickerCollectQualitySaveBtn,
      ui.elements.studioGenArchiveSaveBtn, ui.elements.v2MediaLimitsSaveBtn];
    for (const b of buttons) {
      assert.ok(b.disabled);
      b.disabled = false;
      await b.click();
      b.disabled = true;
    }
    assert.equal(ui.posts.length, 0);
    ui.getConfig = good;
    await ui.load();
    assert.ok(buttons.every(b => !b.disabled));
    assert.deepEqual(ui.values(), ['on', '', '', '']);
    assert.doesNotMatch(ui.el('Msg').className, /err/);
    await ui.clear();
    ui.expectPost({ sessionOverridePatch: { [p11Key]: null } });
  });
}

const wx = 'wechat:group:101';
const off = { enabled: false };
const patch = (k, v) => ({ sessionOverridePatch: { [k]: v } });
const table = count => Object.fromEntries(Array.from({ length: count }, (_, i) => ['qq:group:' + (i + 1), off]));

function configFixture(collect = defaults) {
  const cfg = { socialV2: { sticker: { collect: structuredClone(collect) } } };
  let disk = structuredClone(cfg);
  const calls = [];
  const route = createSocialV2WakeAndWaitRoutes({
    ROOT: process.cwd(), cfg, socialV2: { conversations: new Map() },
    readConfigObject: () => structuredClone(disk),
    atomicWriteJson: (_, value) => { calls.push('disk'); disk = structuredClone(value); },
    sqliteMemory: { setAffectionConfig: () => calls.push('affection') },
    refreshAllDefaultWakeConfigsV2: () => calls.push('wake'),
    syncProactiveTimersV2: () => calls.push('timer'),
    saveSocialV2State() {}, log() {},
  });
  return {
    cfg, calls, disk: () => disk, route,
    save: (collect, extra) => post(route, 'config', { sticker: { collect }, ...extra }),
    preset: (action, extra) => post(route, 'custom-preset', { action, ...extra }),
  };
}

test('strict config rejects malformed patches before disk, runtime or other setters change', async () => {
  const f = configFixture();
  const before = structuredClone(f.cfg);
  const invalid = [
    { enabled: 1 }, { maxPerTurn: true }, { maxPerMinute: '0x10' }, { maxPerHour: '-0' },
    { sessionOverrides: [], ...patch(wx, off) }, { sessionOverrides: null, ...patch(wx, null) },
    { sessionOverrides: { 'QQ:GROUP:00101': off, [p11Key]: off } },
    { sessionOverridePatch: { [wx]: off, [p11Key]: null } },
    ...[null, {}, [], 1, false].map(sessionOverridePatch => ({ sessionOverridePatch })),
    ...[[], 1, false, 'bad'].map(sessionOverrides => ({ sessionOverrides })),
  ];
  for (const k of [...FORBIDDEN_KEYS, 'group:101', 'tg:group:101', 'qq:group:0', 'qq:private:-1',
    'wechat:group:' + String(Number.MAX_SAFE_INTEGER + 1)]) {
    invalid.push(patch(k, null), { sessionOverrides: { [k]: off } });
  }
  for (const k of FORBIDDEN_KEYS) invalid.push({ [k]: true }, { group: { ...off, [k]: 1 } });
  for (const rule of [{}, [], true, 'bad', { ...off, typo: 1 }, { ...off, maxPerTurn: -1 }, { enabled: 'on' }]) {
    for (const k of ['group', 'private', 'ownerPrivate']) invalid.push({ [k]: rule });
    invalid.push(patch(wx, rule), { sessionOverrides: { [wx]: rule } });
  }
  for (const raw of invalid) {
    const res = await f.save(raw, { affection: { enabled: true }, forceSyncSessions: 'all' });
    assert.equal(res.status, 400, JSON.stringify(raw));
    assert.ok(res.data.error);
  }
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.cfg, before);
  assert.deepEqual(f.disk(), before);
  assert.equal((await f.save('invalid-string')).status, 200);
  assert.deepEqual(f.cfg.socialV2.sticker.collect, defaults);
});

test('table limit, canonical conflict, replacement, deletion, and grandfathered overflow', async () => {
  const f = configFixture();
  assert.equal((await f.save({ sessionOverrides: table(101) })).status, 400);
  assert.equal((await f.save({ sessionOverrides: table(100) })).status, 200);
  assert.equal((await f.save(patch(wx, off))).status, 400);
  assert.equal((await f.save(patch('QQ:GROUP:001', { maxPerTurn: 3 }))).status, 200);
  assert.deepEqual(f.cfg.socialV2.sticker.collect.sessionOverrides['qq:group:1'], { maxPerTurn: 3 });
  assert.equal((await f.save(patch('qq:group:1', null))).status, 200);
  assert.equal((await f.save(patch(wx, off))).status, 200);
  for (const sessionOverrides of [{}, null]) {
    await f.save({ sessionOverrides });
    assert.ok(!Object.hasOwn(f.cfg.socialV2.sticker.collect, 'sessionOverrides'));
    await f.save(patch(wx, off));
  }
  const old = configFixture({ sessionOverrides: table(105) });
  await old.save({ maxEdge: 500 });
  assert.equal(Object.keys(old.cfg.socialV2.sticker.collect.sessionOverrides).length, 105);
  assert.equal((await old.save(patch(p11Key, { maxPerHour: 9 }))).status, 200);
  assert.equal((await old.save(patch(wx, off))).status, 400);
  assert.equal((await old.save(patch(p11Key, null))).status, 200);
  assert.equal(Object.keys(old.cfg.socialV2.sticker.collect.sessionOverrides).length, 104);
});

test('two stale tabs edit disjoint sessions and a restart keeps valid rules without replaying patches', async t => {
  const f = configFixture({ ...defaults, ...quality, enabled: false });
  const tabs = [createP11Ui(), createP11Ui()];
  for (const [i, tab] of tabs.entries()) {
    tab.postConfig = async body => (await f.save(body.sticker.collect)).data;
    await tab.load();
    tab.scope('session');
    tab.key([p11Key, wx][i]);
    tab.fill(i ? 'off' : 'on', '0.2');
  }
  await Promise.all(tabs.map(tab => tab.save()));
  const saved = f.disk().socialV2.sticker.collect;
  assert.deepEqual(saved.sessionOverrides, {
    [wx]: { enabled: false, maxPerTurn: 1 }, [p11Key]: { enabled: true, maxPerTurn: 1 },
  });
  assert.equal(resolveStickerCollectPolicy(saved, { key: p11Key }).enabled, true);
  assert.equal(resolveStickerCollectPolicy(saved, { key: wx }).enabled, false);
  assert.equal(Object.hasOwn(saved, 'sessionOverridePatch'), false);
  const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'p11-reload-'));
  t.after(() => fs.rmSync(ROOT, { recursive: true, force: true }));
  const boot = createConfigAndTokenGuard({ ROOT, safeResolveAgyBinary: () => '', setRoleInjectMaxChars() {}, log() {} });
  const disk = structuredClone(f.disk());
  const raw = disk.socialV2.sticker.collect;
  raw.sessionOverrides['group:101'] = off;
  Object.assign(raw, patch(p11Key, null));
  disk.socialV2.customPreset = { socialV2: { sticker: { collect: raw } } };
  disk.socialV2.customPresets = [disk.socialV2.customPreset];
  fs.writeFileSync(path.join(ROOT, 'config.json'), JSON.stringify(disk));
  const loaded = boot.loadConfig().socialV2;
  assert.deepEqual(loaded.sticker.collect, saved);
  for (const snapshot of [loaded.customPreset, ...loaded.customPresets]) {
    assert.equal(snapshot.socialV2.sticker.collect.sessionOverrides, undefined);
    assert.equal(snapshot.socialV2.sticker.collect.sessionOverridePatch, undefined);
  }
  fs.writeFileSync(path.join(ROOT, 'config.json'), '{}');
  assert.equal(boot.loadConfig().socialV2.sticker.collect.maxPerTurn, 1);
});

test('snapshots exclude live overrides and encode inheritance across save, apply, rename, delete and legacy restore', async () => {
  const f = configFixture({ ...defaults, private: off, sessionOverrides: { [wx]: off } });
  const clean = snap => {
    const c = snap.socialV2.sticker.collect;
    for (const k of ['sessionOverrides', 'sessionOverridePatch']) assert.ok(!Object.hasOwn(c, k));
    return c;
  };
  await f.preset('save', { id: 'first', name: 'A' });
  assert.deepEqual(clean(f.disk().socialV2.customPreset), { ...defaults, group: null, private: off, ownerPrivate: null });
  await f.save({ group: off, private: null, ownerPrivate: off, sessionOverrides: { [p11Key]: off } });
  await f.preset('apply', { id: 'first' });
  assert.deepEqual(f.cfg.socialV2.sticker.collect, { ...defaults, private: off, sessionOverrides: { [p11Key]: off } });
  const legacy = { id: 'old', socialV2: { sticker: { collect: {
    maxPerTurn: 4, sessionOverrides: { [wx]: off }, ...patch(p11Key, null),
  } } } };
  const first = f.disk().socialV2.customPresets[0];
  await f.save({ group: off }, { customPreset: legacy, customPresets: [first, legacy] });
  clean(f.disk().socialV2.customPreset);
  f.cfg.socialV2.customPresets.forEach(clean);
  f.disk().socialV2.customPreset = legacy;
  f.cfg.socialV2.customPreset = legacy;
  let reply;
  await f.route({ method: 'GET', headers: {} }, {}, new URL('http://localhost/api/socialV2/config'), {
    sendJson: data => { reply = data.config; },
  });
  clean(reply.customPreset);
  assert.ok(legacy.socialV2.sticker.collect.sessionOverrides);
  await f.preset('rename', { id: 'first', name: 'B' });
  clean(f.disk().socialV2.customPreset);
  f.disk().socialV2.customPreset = legacy;
  await f.preset('apply');
  assert.deepEqual(f.cfg.socialV2.sticker.collect, {
    ...defaults, maxPerTurn: 4, private: off, group: off, sessionOverrides: { [p11Key]: off },
  });
  await f.preset('delete', { id: 'first' });
  clean(f.disk().socialV2.customPreset);
  await f.save({ sessionOverrides: null });
  f.disk().socialV2.customPreset = legacy;
  await f.preset('apply');
  assert.equal(f.cfg.socialV2.sticker.collect.sessionOverrides, undefined);
  await f.save(patch(wx, off));
  await f.preset('clear');
  assert.deepEqual(f.cfg.socialV2.sticker.collect.sessionOverrides, { [wx]: off });
});

test('scope lookup ignores inherited containers, infers private and preserves owner inheritance', () => {
  const inherited = Object.create({ group: off, private: off, ownerPrivate: off, sessionOverrides: { [wx]: off } });
  for (const key of [wx, owner.key]) assert.equal(resolveStickerCollectPolicy(inherited, { key, isOwner: true }).enabled, true);
  const cfg = { private: { maxPerHour: 5 }, ownerPrivate: off };
  assert.deepEqual(resolveStickerCollectPolicy(cfg, { key: owner.key, isOwner: true }),
    { ...defaults, enabled: false, maxPerHour: 5, source: 'ownerPrivate' });
});

test('wake boundaries skip malformed values and skip turn checks without any valid wake', () => {
  assert.equal(resolveLastWakeAt({ wakeTimes: [1, 2, -1, NaN, Infinity], lastWakeAt: 8 }), 2);
  assert.equal(resolveLastWakeAt({ wakeTimes: [null], lastWakeAt: NaN, wakeConfig: { lastWakeAt: 7 } }), 7);
  assert.equal(resolveLastWakeAt({ lastWakeAt: 9, wakeConfig: { lastWakeAt: Infinity } }), 9);
  assert.equal(resolveLastWakeAt({ lastWakeAt: 8, wakeConfig: { lastWakeAt: 9 } }), 9);
  assert.equal(resolveLastWakeAt({ lastWakeAt: '9', wakeTimes: [false, 0] }), 0);
  const st = { stickerCollectTimes: [1, 2, 3] };
  const policy = { ...defaults, maxPerMinute: 0, maxPerHour: 0 };
  assert.equal(reserveStickerCollectQuota({ st, policy, isAgentCall: true, now: 4 }).ok, true);
});

test('route authenticates raw then canonical target before access, storage, log and response', async () => {
  const events = [];
  const st = {};
  const ctx = {
    cfg: {}, stickerEnabled: () => true,
    agentTokenOk(k, token) { events.push('auth ' + k); return token === 'yes' || token === k; },
    resolveSessionPlatform(k) { events.push('resolve ' + k); return { ok: true, key: wx, platform: 'wechat' }; },
    v2SessionAllowed(k) { events.push('session ' + k); return true; },
    v2ToolEnabled(k) { events.push('tool ' + k); return true; },
    botPermissions: { evaluate(o) { events.push(o); return { allowed: true }; } },
    getSocialV2State(k) { events.push('state ' + k); return st; },
    async collectStickerV2(k) { events.push('upload ' + k); return { emojiId: 'ok' }; },
    saveSocialV2State(o) { events.push(o); }, log(s) { events.push(s); }, appendActivity(s) { events.push(s); },
  };
  const route = createSocialV2MediaRoutes(ctx);
  const run = token => post(route, 'collect-sticker', { key: 'group:101', messageId: '2' }, { 'x-agent-token': token });
  assert.equal((await run('no')).status, 403);
  assert.deepEqual(events.splice(0), ['auth group:101']);
  assert.equal((await run('group:101')).status, 403);
  const prefix = ['auth group:101', 'resolve group:101', 'auth ' + wx];
  assert.deepEqual(events.splice(0), prefix);
  const res = await run('yes');
  assert.equal(res.data.key, wx);
  assert.deepEqual(events.slice(0, -2), [...prefix, 'session ' + wx, 'tool collectSticker',
    { action: 'collectSticker', actorRole: 'autonomous', sessionKey: wx, groupId: '101', commit: false },
    'state ' + wx, 'upload ' + wx, { key: wx }]);
  for (const s of events.slice(-2)) assert.ok(s.includes(wx));
  events.length = 0;
  ctx.botPermissions.evaluate = () => ({ allowed: false });
  assert.equal((await run('yes')).status, 403);
  assert.deepEqual(events, [...prefix, 'session ' + wx, 'tool collectSticker']);
});

test('platform-specific permissions take precedence and never apply group bans to private chats', async () => {
  const botPermissions = createBotPermissionsManager();
  botPermissions.updateConfig({ groups: { 101: { collectSticker: false }, 'wechat:101': { collectSticker: true } } });
  const cfg = { socialV2: { sticker: { collect: {} }, voice: { enabled: false }, tools: {} } };
  const ctx = {
    cfg, botPermissions, stickerEntries: [], slangEntries: [],
    stickerEnabled: () => true, getSocialV2State: () => ({ unread: [], recentMessages: [] }),
    readRoleState: () => ({}), currentRoleHint: () => '', formatMemoryV2: () => '', formatParticipationV2: () => '',
    selfIdentityTextV2: () => '', confirmedSlangListV2: () => [], replyTimingV2: () => ({}), computeWakeSafetyV2: () => ({}),
  };
  const route = createSocialV2CoreRoutes(ctx);
  async function verify(key, allowed) {
    assert.equal(evaluateStickerCollectAccess({ cfg, key, botPermissions }).collectAllowed, allowed);
    let reply;
    await route({ method: 'GET', headers: {} }, {}, new URL('http://localhost/api/socialV2/prompt?key=' + key), {
      sendJson: data => { reply = data; },
    });
    assert.equal(reply.enabledTools.includes('qq_collect_sticker'), allowed);
    assert.equal(reply.stickers.strategy.includes('偷图与学习'), allowed);
    assert.ok(reply.enabledTools.includes('qq_sticker_note'));
  }
  await verify(p11Key, false);
  await verify(wx, true);
  await verify('qq:private:101', true);
  cfg.socialV2.sticker.collect = { sessionOverrides: { [wx]: off } };
  await verify(wx, false);
  cfg.socialV2.tools.collectSticker = false;
  await verify(owner.key, false);
});

test('same millisecond tokens are independent, idempotent and commit in timestamp order', () => {
  const st = {};
  const policy = { ...defaults, maxPerMinute: 2 };
  const reserve = now => reserveStickerCollectQuota({ st, policy, isAgentCall: true, now });
  const first = reserve(10), second = reserve(10);
  assert.equal(reserve(10).status, 429);
  assert.equal(st.stickerCollectTimes, undefined);
  first.release();
  first.release();
  assert.equal(first.commit().recorded, false);
  const later = reserve(11);
  assert.equal(reserve(11).status, 429);
  assert.equal(later.commit().recorded, true);
  later.release();
  assert.equal(later.commit().recorded, false);
  assert.equal(second.commit().recorded, true);
  assert.deepEqual(st.stickerCollectTimes, [10, 11]);
  policy.maxPerMinute = 0;
  const dup = reserve(12), success = reserve(12);
  assert.equal(dup.commit({ deduplicated: true }).recorded, false);
  success.commit();
  assert.deepEqual(st.stickerCollectTimes, [10, 11, 12]);
});

test('pending uploads are absent from real persistence at 1000, sorted success survives save and restore', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p11-state-'));
  const previous = globalThis.__qqCatFlushSocialV2State;
  t.after(() => {
    globalThis.__qqCatFlushSocialV2State = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const file = path.join(dir, 'sessions.json');
  const times = Array.from({ length: 1000 }, (_, i) => i + 1);
  const st = { unread: [], recentMessages: [], sendTimes: [], wakeTimes: [], stickerCollectTimes: [...times].reverse() };
  const socialV2 = { conversations: new Map([[wx, st]]), quarantinedConversations: new Map() };
  const read = file => JSON.parse(readFileSync(file, 'utf8'));
  const persistence = createSocialV2Persistence({
    cfg: {}, socialV2, socialV2File: file, initialPromptsFile: path.join(dir, 'prompts.json'),
    sessionTransportMap: new Map(), wechatEntityIds: { groups: new Set() }, seenForwardIds: new Map(),
    seedContactsCacheFromDisk() {}, readJsonSafe: read, atomicWriteJson: (p, v) => fs.writeFileSync(p, JSON.stringify(v)),
    defaultWakeConfigV2: () => ({ triggers: {} }), pickWakeTriggersV2: () => ({}), normalizeSpeakerIdsV2: () => [],
    refreshDefaultWakeConfigV2() {}, rememberAgentToken() {}, ensureWakeableV2() {}, scheduleProactiveCheckV2() {},
  });
  const reserve = now => reserveStickerCollectQuota({ st, policy: { enabled: true }, isAgentCall: true, now });
  const oldest = reserve(1), pending = reserve(1001);
  persistence.saveSocialV2State({ immediate: true });
  assert.deepEqual(read(file).conversations[wx].stickerCollectTimes, times);
  pending.commit();
  oldest.commit();
  const expected = [...times.slice(1), 1001];
  assert.deepEqual(st.stickerCollectTimes, expected);
  assert.deepEqual(normalizeStickerCollectTimes([null, -1, 3, 0, '4', Infinity, NaN, 1]), [1, 3]);
  persistence.saveSocialV2State({ immediate: true });
  const raw = read(file);
  assert.deepEqual(raw.conversations[wx].stickerCollectTimes, expected);
  raw.conversations[wx].stickerCollectTimes = [null, -1, ...expected.toReversed(), 1];
  fs.writeFileSync(file, JSON.stringify(raw));
  socialV2.conversations.clear();
  persistence.loadSocialV2State();
  assert.deepEqual(socialV2.conversations.get(wx).stickerCollectTimes, expected);
  persistence.flushSocialV2StateNow();
});

test('replacement, local duplicates, admin, failed upload and post-commit errors never corrupt quota', async () => {
  const st = {}, sessions = new Map([[wx, st]]);
  const saved = [];
  const ctx = {
    cfg: {}, socialV2: { conversations: sessions }, getSocialV2State: k => sessions.get(k),
    stickerEnabled: () => true, v2ToolEnabled: () => true, agentTokenOk: () => true, v2SessionAllowed: () => true,
    saveSocialV2State: o => saved.push(o), log() {}, appendActivity() {},
  };
  const route = createSocialV2MediaRoutes(ctx);
  const run = (agent = true) => post(route, 'collect-sticker', { key: wx, messageId: '1' }, agent ? { 'x-agent-token': 'ok' } : {});
  ctx.collectStickerV2 = async () => { sessions.set(wx, {}); return {}; };
  await run();
  assert.equal(sessions.get(wx).stickerCollectTimes, undefined);
  assert.equal(st.stickerCollectTimes, undefined);
  sessions.set(wx, st);
  ctx.collectStickerV2 = async () => ({ deduplicated: true, via: 'local_pack', matchReason: 'local_import_duplicate' });
  assert.equal((await run()).status, 200);
  ctx.collectStickerV2 = async () => ({ emojiId: 'ok' });
  await run(false);
  assert.deepEqual(saved, []);
  assert.equal(st.stickerCollectTimes, undefined);
  ctx.log = () => { throw Error('logger'); };
  assert.equal((await run()).status, 200);
  assert.deepEqual(saved, [{ key: wx }]);
  ctx.saveSocialV2State = () => { throw Error('writer'); };
  assert.equal((await run()).status, 200);
  assert.equal(st.stickerCollectTimes.length, 2);
  assert.equal((await run()).status, 429);
});

test('media kind, type, placeholders and pre-resolved hint inputs agree', () => {
  const rows = ['image', 'sticker', 'face'].flatMap(kind => ['kind', 'type'].map(field =>
    ({ messageId: kind + field, media: [{ [field]: kind }] })));
  const imageIds = extractUnreadStickerImageIds([...rows, ...rows, { messageId: 'a', plain: '[表情]' }]);
  assert.deepEqual(imageIds, [...rows.map(m => m.messageId), 'a']);
  assert.match(hint({ imageIds, policy: { ...defaults, maxPerTurn: 0 }, collectCfg: off }), /facekind, facetype, a/);
});

test('UI rejects badInput and non-decimal values, preserves dirty edits and refreshes all candidates', async () => {
  const ui = createP11Ui({ enabled: false }, true);
  await ui.load();
  ui.scope('group');
  assert.equal(ui.el('Enabled').options[0].disabled, false);
  for (const value of ['1e2', '-0', '-1', '0x10', '1.', '.5', '9'.repeat(400), '']) {
    ui.el('Hour').validity = { badInput: !value };
    ui.fill('on', '3', '', value);
    await ui.save();
    assert.match(ui.el('Msg').className, /err/);
  }
  assert.equal(ui.posts.length, 0);
  ui.el('Hour').validity = {};
  ui.fill('on', '0.' + '0'.repeat(330) + '1', '', '4');
  ui.el('Turn').input();
  const before = ui.values();
  const pending = Promise.withResolvers();
  ui.getConfig = () => pending.promise;
  const load = ui.load();
  assert.equal(ui.el('Turn').disabled, false);
  pending.resolve({ ok: true, config: { sticker: { collect: { enabled: false, group: off, sessionOverrides: table(100) } } } });
  await load;
  assert.deepEqual(ui.values(), before);
  assert.equal(ui.options.length, 100);
  assert.match(ui.summary(), /群聊：禁止.*qq:group:6.*\+其余 94 条$/);
  assert.doesNotMatch(ui.summary(), /qq:group:7/);
  ui.postConfig = async () => ({ ok: true });
  await ui.save();
  ui.expectPost({ group: { enabled: true, maxPerTurn: 1, maxPerHour: 4 } });
  assert.match(ui.el('Msg').textContent, /回显/);
  await ui.load();
  assert.deepEqual(ui.values(), before);
  ui.scope('global');
  assert.equal(ui.el('Enabled').value, 'off');
  assert.equal(ui.el('Enabled').options[0].disabled, true);
});

test('UI late GET cannot resurrect the last session after a newer successful clear', async () => {
  const ui = createP11Ui({ sessionOverrides: { [wx]: off } }, true);
  await ui.load();
  ui.scope('session');
  ui.key(wx);
  const pending = Promise.withResolvers();
  const savedGet = ui.getConfig;
  ui.getConfig = () => pending.promise;
  const load = ui.load();
  ui.getConfig = savedGet;
  await ui.clear();
  ui.expectPost(patch(wx, null));
  pending.resolve({ ok: true, config: { sticker: { collect: { sessionOverrides: { [wx]: off } } } } });
  await load;
  ui.key(wx);
  assert.deepEqual(ui.values(), ['inherit', '', '', '']);
  assert.deepEqual(ui.options, []);
  assert.ok(!ui.summary().includes(wx));
});

test('old social form links to the sticker panel and submits only remark and sharing controls', () => {
  const html = assembleConsoleTemplate(new URL('../public/partials/07-social-engine.html', import.meta.url));
  const js = readConsoleViewSource('social-v2');
  const studio = studioHtml;
  assert.doesNotMatch(html + js, /v2StickerCollect(?:Enabled|PerMin|PerHour)|id: 'stickerCollect'/);
  assert.match(html, /data-view="persona" data-target="section-sticker-ops"/);
  const ui = createP11Ui();
  const details = { open: false };
  ui.el('Scope').closest = selector => selector === 'details' ? details : null;
  ui.document.click({ target: { dataset: { target: 'section-sticker-ops' } } });
  assert.equal(details.open, true);
  assert.match(studio, /<section[^>]*id="section-sticker-ops"[^>]*data-persona-panel="stickers"/);
  assert.match(studio, /私聊默认（含主人）/);
  assert.match(studio, /qq:group:123 或 wechat:private:456/);
  assert.match(html, /data-v2-tool="collectSticker"/);
  for (const id of ['v2StickerCollectRemarkMax', 'v2StickerCollectShareGroups']) {
    assert.ok(html.includes(id) && js.includes(id));
  }
  const fields = js.match(/collect: \{([^}]+v2StickerCollectRemarkMax[^}]+)\}/)[1];
  assert.doesNotMatch(fields, /enabled|maxPer(?:Turn|Minute|Hour)/);
  const actual = runInNewContext('({' + fields + '})', { document: { getElementById: () => ({ checked: true, value: '15' }) } });
  assert.deepEqual(structuredClone(actual), { shareAcrossGroups: true, maxRemarkChars: 15 });
});

test('two simultaneous route uploads share capacity but never refund a successful sibling', async t => {
  t.mock.method(Date, 'now', () => 100);
  for (const duplicate of [false, true]) {
    const events = [Promise.withResolvers(), Promise.withResolvers()];
    const started = Promise.withResolvers();
    let n = 0;
    const st = { wakeTimes: [10] };
    const run = mediaFixture({ maxPerTurn: 2 }, st, () => {
      const event = events[n++];
      if (n === events.length) started.resolve();
      return event.promise;
    });
    const first = run(), second = run();
    await started.promise;
    assert.equal((await run()).status, 429);
    assert.equal(st.stickerCollectTimes, undefined);
    events[1].resolve({ emojiId: 'ok' });
    assert.equal((await second).status, 200);
    assert.equal((await run()).status, 429);
    if (duplicate) events[0].resolve({ emojiId: 'ok', deduplicated: true });
    else events[0].reject(Error('upload failed'));
    assert.equal((await first).status, duplicate ? 200 : 500);
    assert.deepEqual(st.stickerCollectTimes, [100]);
  }
});

test('same-millisecond previous-turn reservation or commit does not consume next-turn quota', () => {
  const policy = { enabled: true, maxPerTurn: 1, maxPerMinute: 10, maxPerHour: 100 };
  const st = { wakeTimes: [500] };
  // Turn 1 late reservation arrives at t=1000 before Turn 2 wakes in the exact same millisecond.
  const turn1Res = reserveStickerCollectQuota({ st, policy, isAgentCall: true, now: 1000 });
  assert.equal(turn1Res.ok, true);
  // Turn 2 wakes at t=1000 (same millisecond!).
  st.wakeTimes.push(1000);
  // While Turn 1 is still pending at t=1000, Turn 2 must still be allowed its own first slot.
  const turn2Res = reserveStickerCollectQuota({ st, policy, isAgentCall: true, now: 1000 });
  assert.equal(turn2Res.ok, true);
  // Turn 2's own reservation must still block a second request in Turn 2.
  const turn2Blocked = reserveStickerCollectQuota({ st, policy, isAgentCall: true, now: 1000 });
  assert.equal(turn2Blocked.ok, false);
  assert.equal(turn2Blocked.status, 429);
  // Commit Turn 1 (ts=1000) and release Turn 2; Turn 2 still has 0 committed slots for its turn.
  assert.equal(turn1Res.commit().recorded, true);
  turn2Res.release();
  const turn2AfterTurn1Commit = reserveStickerCollectQuota({ st, policy, isAgentCall: true, now: 1000 });
  assert.equal(turn2AfterTurn1Commit.ok, true);
  assert.equal(turn2AfterTurn1Commit.commit().recorded, true);
  // Now Turn 2 has committed 1 slot -> Turn 2 blocked, and minute window sees both (2 total).
  assert.equal(reserveStickerCollectQuota({ st, policy, isAgentCall: true, now: 1000 }).status, 429);
  assert.deepEqual(st.stickerCollectTimes, [1000, 1000]);
  const minuteStrict = { enabled: true, maxPerTurn: 5, maxPerMinute: 2, maxPerHour: 100 };
  st.wakeTimes.push(1001);
  assert.equal(reserveStickerCollectQuota({ st, policy: minuteStrict, isAgentCall: true, now: 1001 }).status, 429);
});
