import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteMemoryEngine } from '../src/memory-sqlite.js';
import { createMemoryV2Routes } from '../src/routes/memory-v2.js';
import { createSemanticAuxClient } from '../src/semantic-backend.js';

const DUMMY_ORIGIN = ['ht' + 'tp:', '', '127.0.0.1:3120'].join('/');

async function invokeMemoryRoute(handler, { method = 'POST', pathname = '', body = {}, headers = {} } = {}) {
  let statusCode = 200;
  let payload = null;
  const req = { method, headers };
  const url = new URL(`${DUMMY_ORIGIN}${pathname}`);
  const handled = await handler(req, {}, url, {
    readBody: async () => body,
    sendJson: (data, code = 200) => {
      statusCode = code;
      payload = data;
    },
  });
  return { handled, statusCode, payload };
}

// 1. Backwards-compatible migration: legacy member_profiles without consolidated_at auto-upgrades cleanly
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-mem-mig-'));
  try {
    const legacyDbPath = path.join(tmpDir, 'memory-v2.sqlite');
    const rawDb = new DatabaseSync(legacyDbPath);
    rawDb.exec(`
      CREATE TABLE member_profiles (
        group_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        nickname TEXT NOT NULL DEFAULT '',
        summary TEXT NOT NULL DEFAULT '',
        tags_json TEXT NOT NULL DEFAULT '[]',
        msg_count INTEGER NOT NULL DEFAULT 0,
        interaction_count INTEGER NOT NULL DEFAULT 0,
        affinity INTEGER NOT NULL DEFAULT 0,
        last_seen_at INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (group_id, user_id)
      );
      INSERT INTO member_profiles(group_id, user_id, nickname, summary, msg_count, last_seen_at, updated_at)
      VALUES ('10086', '50001', '老群友', '旧库已有摘要', 12, 1700000000000, 1700000000000);
    `);
    rawDb.close();

    const mem = createSqliteMemoryEngine({ stateDir: tmpDir, log: () => {} });
    const prof = mem.listProfiles({ groupId: '10086' }).find((p) => p.userId === '50001');
    assert.ok(prof, '旧库迁移后应保留已有画像记录');
    assert.equal(prof.consolidatedAt, 0, '旧库自动补齐 consolidated_at 默认应为 0');
    const det = mem.getMemberDetail({ groupId: '10086', userId: '50001' });
    assert.equal(det.profile?.consolidatedAt, 0, 'getMemberDetail 应暴露 consolidatedAt');
    mem.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// 2. POST /api/memory-v2/flush: uses consolidated_at (not impossible lastSeenAt > updatedAt), round-robins across >3 stale profiles, includes private, and skips fresh/manual
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-mem-flush-'));
  try {
    const mem = createSqliteMemoryEngine({ stateDir: tmpDir, log: () => {} });
    const now = Date.now();
    const targets = [
      { groupId: '10086', userId: '51001', scope: 'qq:group:10086', nick: '甲群友', topic: '机械键盘' },
      { groupId: '10086', userId: '51002', scope: 'qq:group:10086', nick: '乙群友', topic: '手冲咖啡' },
      { groupId: '10086', userId: '51003', scope: 'qq:group:10086', nick: '丙群友', topic: '胶片摄影' },
      { groupId: '10086', userId: '51004', scope: 'qq:group:10086', nick: '丁群友', topic: '公路骑行' },
      { groupId: 'private', userId: '51005', scope: 'qq:private:51005', nick: '私聊好友', topic: '深夜听歌' },
    ];
    for (let i = 0; i < targets.length; i += 1) {
      const t = targets[i];
      for (let m = 0; m < 6; m += 1) {
        mem.recordEvent({
          scope: t.scope,
          groupId: t.groupId === 'private' ? '' : t.groupId,
          userId: t.userId,
          nickname: t.nick,
          text: `我平时很喜欢研究${t.topic}相关的新东西第${m + 1}条`,
          isSelf: false,
          ts: now - 3_600_000 + i * 10_000 + m * 1000,
        });
      }
      // First LLM consolidation at T - 30min so summary_source / dm_summary_source === 'llm'
      await mem.consolidateMemberAsync({
        groupId: t.groupId,
        userId: t.userId,
        nowMs: now - 1_800_000 + i * 1000,
        llmConsolidate: async () => ({
          relation: `爱聊${t.topic}的朋友`,
          aliases: [],
          tags: [t.topic],
          summary: `长期关注${t.topic}的活跃成员，发言风格自然随和。`,
          facts: [],
          jokes: [],
          relations: [],
        }),
      });
      // New message arrives AFTER consolidation: recordEvent sets BOTH last_seen_at & updated_at = T - 60s
      // Previously lastSeenAt > updatedAt was always false; now lastSeenAt > consolidatedAt must be true!
      mem.recordEvent({
        scope: t.scope,
        groupId: t.groupId === 'private' ? '' : t.groupId,
        userId: t.userId,
        nickname: t.nick,
        text: `最近又发现了${t.topic}的新玩法和同好圈子`,
        isSelf: false,
        ts: now - 60_000 + i * 1000,
      });
    }

    // Add a manual-summary member who should still be skipped by flush
    for (let m = 0; m < 6; m += 1) {
      mem.recordEvent({
        scope: 'qq:group:10086',
        groupId: '10086',
        userId: '51099',
        nickname: '手写群友',
        text: `测试手写保护消息第${m + 1}条`,
        isSelf: false,
        ts: now - 30_000 + m * 100,
      });
    }
    mem.upsertProfile({ groupId: '10086', userId: '51099', summary: '管理员手工锁定的摘要' });

    const seenByFlush = [];
    const embeddedIds = [];
    const handler = createMemoryV2Routes({
      getCfg: () => ({ semanticAux: { backend: 'antigravity' }, allow: { groups: ['10086'] } }),
      ROOT: tmpDir,
      readConfigObject: () => ({}),
      atomicWriteJson: () => {},
      botPermissions: {},
      silenceJudge: {},
      sqliteMemory: mem,
      semanticAux: {
        consolidateMemberProfileWithLlm: async ({ groupId, userId }) => {
          seenByFlush.push(`${groupId}:${userId}`);
          const hit = targets.find((x) => x.groupId === groupId && x.userId === userId);
          return {
            relation: `近期分享${hit?.topic || '日常'}新玩法的熟人`,
            aliases: [],
            tags: [hit?.topic || '日常'],
            summary: `近期持续分享${hit?.topic || '日常'}的新玩法与心得体验。`,
            facts: [{ content: `近期在探索${hit?.topic || '日常'}的新玩法`, kind: 'episodic', category: '喜好', importance: 3 }],
            jokes: [],
            relations: [],
          };
        },
      },
      embedSingleFactQuietly: (id) => { embeddedIds.push(id); },
      getMemContactsCached: async () => ({ friends: [], friendMap: new Map(), groupMap: new Map(), dismissedFriendUids: new Set() }),
      sanitizeDisplayName: (s) => String(s || '').trim(),
    });

    // Verify every target currently has lastSeenAt === updatedAt (the old bug!) yet lastSeenAt > consolidatedAt
    for (const t of targets) {
      const p = mem.listProfiles({ groupId: t.groupId }).find((x) => x.userId === t.userId);
      assert.equal(p.lastSeenAt, p.updatedAt, '新消息后 lastSeenAt 与 updatedAt 相等，旧条件必失效');
      assert.ok(p.lastSeenAt > p.consolidatedAt, '新消息后 lastSeenAt 必须大于 consolidatedAt');
    }

    // Flush #1: picks first 3 stale profiles (sorted by consolidatedAt ASC)
    const f1 = await invokeMemoryRoute(handler, { method: 'POST', pathname: '/api/memory-v2/flush' });
    assert.equal(f1.statusCode, 200);
    assert.equal(f1.payload.ok, true);
    assert.equal(f1.payload.deepConsolidated, 3, '第 1 次消化积压应深度整理 3 位已过期画像');
    assert.equal(f1.payload.deepPendingProfiles, 2, '第 1 次后应提示仍有 2 位待继续消化');
    assert.ok(embeddedIds.length >= 3, 'flush 新增的事实应静默触发向量同步');

    // Flush #2: picks remaining 2 stale profiles (including private:51005!)
    const f2 = await invokeMemoryRoute(handler, { method: 'POST', pathname: '/api/memory-v2/flush' });
    assert.equal(f2.payload.deepConsolidated, 2, '第 2 次消化积压应轮转消化剩余 2 位（含私聊画像）');
    assert.equal(f2.payload.deepPendingProfiles, 0, '全部消化完后待处理数应归零');
    assert.ok(seenByFlush.includes('private:51005'), '消化积压应能覆盖到有新发言的私聊画像');
    assert.ok(!seenByFlush.includes('10086:51099'), '手写摘要成员应保持不被 flush 覆盖');
    assert.equal(new Set(seenByFlush).size, 5, '两轮共应不重不漏覆盖全部 5 位成员');

    // Flush #3: no new messages -> 0 LLM consolidations
    const f3 = await invokeMemoryRoute(handler, { method: 'POST', pathname: '/api/memory-v2/flush' });
    assert.equal(f3.payload.deepConsolidated, 0, '无新发言时再次消化积压不应重复消耗 LLM');
    assert.equal(f3.payload.deepPendingProfiles, 0);

    // Record a brand new message for private:51005 -> becomes stale again
    mem.recordEvent({
      scope: 'qq:private:51005',
      userId: '51005',
      nickname: '私聊好友',
      text: '今天凌晨又单曲循环了一首新歌',
      isSelf: false,
      ts: Date.now() + 5000,
    });
    const f4 = await invokeMemoryRoute(handler, { method: 'POST', pathname: '/api/memory-v2/flush' });
    assert.equal(f4.payload.deepConsolidated, 1, '新增私聊发言后消化积压应重新命中该私聊画像');
    assert.equal(seenByFlush.at(-1), 'private:51005');

    // Verify LLM error fallback does NOT advance consolidated_at
    const beforeFail = mem.listProfiles({ groupId: 'private' }).find((x) => x.userId === '51005').consolidatedAt;
    const failRes = await mem.consolidateMemberAsync({
      groupId: 'private',
      userId: '51005',
      nowMs: beforeFail + 60_000,
      llmConsolidate: async () => { throw new Error('simulated transient error'); },
    });
    assert.equal(failRes.ok, true);
    assert.equal(failRes.mode, 'rule');
    const afterFail = mem.listProfiles({ groupId: 'private' }).find((x) => x.userId === '51005').consolidatedAt;
    assert.equal(afterFail, beforeFail, 'LLM 异常降级为规则时不得推进 consolidated_at，避免掩盖待整理状态');

    mem.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// 3. Private context bundle, qq:private: compatibility, WeChat isolation, Wiki dm_relation & daily diary facts
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-mem-priv-ctx-'));
  try {
    const mem = createSqliteMemoryEngine({ stateDir: tmpDir, log: () => {} });
    const now = Date.now();
    // Seed QQ private conversation using modern `qq:private:` scope (both user & bot messages!)
    const qqMsgs = [
      { uid: '52001', nick: '测试好友', self: false, text: '我最近一直在学 Rust 异步编程' },
      { uid: '99999', nick: '哈基米', self: true, text: '哇，你是在用 tokio 写服务端吗？' },
      { uid: '52001', nick: '测试好友', self: false, text: '对的，晚上写完代码还会去夜跑五公里' },
      { uid: '99999', nick: '哈基米', self: true, text: '夜跑五公里太自律啦！' },
      { uid: '52001', nick: '测试好友', self: false, text: '顺便周末打算去露营看星星' },
      { uid: '99999', nick: '哈基米', self: true, text: '记得带厚外套呀' },
      { uid: '52001', nick: '测试好友', self: false, text: '好嘞，已经准备好了帐篷和睡袋' },
      { uid: '52001', nick: '测试好友', self: false, text: '明天还要早起赶地铁上班' },
      { uid: '52001', nick: '测试好友', self: false, text: '今天先晚安啦' },
    ];
    qqMsgs.forEach((m, idx) => {
      mem.recordEvent({
        scope: 'qq:private:52001',
        userId: m.uid,
        nickname: m.nick,
        text: m.text,
        isSelf: m.self,
        ts: now - 600_000 + idx * 10_000,
      });
    });
    // Seed WeChat private conversation with same numeric UID to confirm strict isolation
    mem.recordEvent({
      scope: 'wechat:private:52001',
      userId: '52001',
      nickname: '微信同号',
      text: '微信渠道专属机密话题',
      isSelf: false,
      ts: now - 100_000,
    });
    // Existing DM fact saved with qq:private: prefix & empty ownerUid
    mem.addFact({
      scope: 'qq:private:52001',
      visibility: 'dm',
      category: '技术',
      content: '此前已记录：偏好使用命令行终端工具',
      importance: 4,
      nowMs: now - 500_000,
    });

    const bundle = mem.collectMemberContextBundle({ groupId: 'private', userId: '52001' });
    assert.ok(bundle.dialogueEvents.some((e) => e.isSelf && e.text.includes('tokio')), 'QQ 私聊上下文必须包含 qq:private: 下的机器人回复');
    assert.ok(bundle.dialogueEvents.some((e) => !e.isSelf && e.text.includes('Rust')), 'QQ 私聊上下文必须包含用户发言');
    assert.ok(!bundle.dialogueEvents.some((e) => e.text.includes('微信渠道专属机密话题')), 'QQ 私聊上下文严禁混入微信私聊消息');

    let captured = null;
    const cons = await mem.consolidateMemberAsync({
      groupId: 'private',
      userId: '52001',
      nowMs: now,
      llmConsolidate: async (args) => {
        captured = args;
        return {
          relation: '常在深夜聊技术的私聊搭子',
          aliases: ['小R'],
          tags: ['Rust', '夜跑', '露营'],
          summary: '正在自学 Rust 与 tokio 异步编程，平时自律夜跑五公里，周末计划去露营看星星。',
          facts: [
            { content: '正在学习 Rust 与 tokio 异步编程', kind: 'fact', category: '技术', importance: 4 },
            { content: '晚上写完代码后会去夜跑五公里', kind: 'fact', category: '生活', importance: 3 },
          ],
          jokes: [],
          relations: [],
        };
      },
    });
    assert.equal(cons.ok, true);
    assert.equal(cons.mode, 'llm');
    assert.equal(cons.factsAdded, 2);
    assert.ok(captured.dialogueEvents.some((e) => e.isSelf && e.text.includes('tokio')), '送入 LLM 的私聊上下文应包含完整问答链路');
    assert.ok(captured.existingFacts.some((f) => f.content.includes('命令行终端工具')), 'existingFacts 应兼容 qq:private: 前缀的已有私聊事实');

    // Rebuild Wiki & check member Wiki dm_relation + qq:private diary factCount
    mem.rebuildWikiPages({ nowMs: now });
    const memberWiki = mem.getWikiPage('member:private:52001');
    assert.ok(memberWiki, '应生成私聊成员 Wiki 页');
    assert.ok(memberWiki.markdown.includes('常在深夜聊技术的私聊搭子'), '私聊成员 Wiki 应展示 dm_relation');

    const diaries = mem.listWikiPages({ scope: 'qq:private:52001', kind: 'diary' });
    assert.ok(diaries.length >= 1, '应生成 qq:private 每日私聊日记');
    assert.ok(diaries[0].factCount >= 2, `私聊日记应跨前缀统计到当日沉淀的 private: 事实，实际=${diaries[0].factCount}`);

    // Semantic backend prompt scene label must distinguish WeChat private / WeChat group
    const seenPrompts = [];
    const semClient = createSemanticAuxClient({
      getConfig: () => ({ backend: 'antigravity', enabled: true }),
      antigravityChatFn: async ({ prompt }) => {
        seenPrompts.push(prompt);
        return '{"relation":"","aliases":[],"tags":[],"summary":"","facts":[],"jokes":[],"relations":[]}';
      },
    });
    await semClient.consolidateMemberProfileWithLlm({
      groupId: 'wechat:private',
      userId: '52001',
      nickname: '微信好友',
      dialogueEvents: [{ userId: '52001', nickname: '微信好友', text: '测试消息', isSelf: false, createdAt: now }],
    });
    await semClient.consolidateMemberProfileWithLlm({
      groupId: 'wechat:80001',
      userId: '52001',
      nickname: '微信群友',
      dialogueEvents: [{ userId: '52001', nickname: '微信群友', text: '测试群消息', isSelf: false, createdAt: now }],
    });
    assert.ok(seenPrompts[0].includes('场景=微信私聊'), 'wechat:private 场景标签应为「微信私聊」而非 QQ群');
    assert.ok(seenPrompts[1].includes('场景=微信群(80001)'), 'wechat:<gid> 场景标签应为「微信群(...)」而非 QQ群');

    mem.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// 4. Dedicated private consolidation route: clean error when no private history; auto-bootstrap when private raw_events exist; group upsert preserves dm_summary_source='llm'
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hakimi-mem-priv-btn-'));
  try {
    const mem = createSqliteMemoryEngine({ stateDir: tmpDir, log: () => {} });
    const now = Date.now();
    // User 53001 only chatted in group 10086, never in DM
    mem.recordEvent({ scope: 'qq:group:10086', groupId: '10086', userId: '53001', nickname: '纯群友', text: '我在群里冒个泡', isSelf: false, ts: now });

    // User 53002 has a bot-only/migrated DM event without a private member_profiles row yet
    mem.recordEvent({ scope: 'qq:private:53002', userId: '99999', nickname: '哈基米', text: '欢迎找我私聊呀', isSelf: true, ts: now - 20_000 });
    mem.recordEvent({ scope: 'qq:private:53002', userId: '53002', nickname: '新私聊友', text: '我平时喜欢喝乌龙茶和拼乐高', isSelf: false, ts: now - 10_000 });
    mem.deleteProfile({ groupId: 'private', userId: '53002' }); // Simulate missing private row while raw_events still exist

    const embedded = [];
    const handler = createMemoryV2Routes({
      getCfg: () => ({ semanticAux: { backend: 'antigravity' }, allow: { groups: ['10086'] } }),
      ROOT: tmpDir,
      readConfigObject: () => ({}),
      atomicWriteJson: () => {},
      botPermissions: {},
      silenceJudge: {},
      sqliteMemory: mem,
      semanticAux: {
        consolidateMemberProfileWithLlm: async () => ({
          relation: '爱拼乐高的私聊好友',
          aliases: [],
          tags: ['乌龙茶', '乐高'],
          summary: '平时喜欢一边喝乌龙茶一边拼乐高的私聊好友。',
          facts: [{ content: '平时喜欢喝乌龙茶和拼乐高', kind: 'fact', category: '喜好', importance: 4 }],
          jokes: [],
          relations: [],
        }),
      },
      embedSingleFactQuietly: (id) => { embedded.push(id); },
      getMemContactsCached: async () => ({ friends: [], friendMap: new Map(), groupMap: new Map(), dismissedFriendUids: new Set() }),
      sanitizeDisplayName: (s) => String(s || '').trim(),
    });

    // Case A: no private history -> clear 400 error message
    const noHist = await invokeMemoryRoute(handler, {
      method: 'POST',
      pathname: '/api/memory-v2/member-consolidate',
      body: { groupId: 'private', userId: '53001' },
    });
    assert.equal(noHist.statusCode, 400);
    assert.equal(noHist.payload.ok, false);
    assert.equal(noHist.payload.reason, 'no_private_history');
    assert.match(noHist.payload.error, /暂无私聊互动记录/);

    // Case B: missing private profile row but private raw_events exist -> auto-bootstraps & consolidates via LLM
    const bootRes = await invokeMemoryRoute(handler, {
      method: 'POST',
      pathname: '/api/memory-v2/member-consolidate',
      body: { groupId: 'private', userId: '53002' },
    });
    assert.equal(bootRes.statusCode, 200);
    assert.equal(bootRes.payload.ok, true);
    assert.equal(bootRes.payload.mode, 'llm');
    assert.equal(bootRes.payload.factsAdded, 1);
    assert.equal(embedded.length, 1);

    // Case C: saving group profile with unchanged dmSummary/dmRelation must NOT pollute dm_summary_source as 'manual'
    mem.recordEvent({ scope: 'qq:group:10086', groupId: '10086', userId: '53002', nickname: '新私聊友', text: '群里也打个招呼', isSelf: false, ts: now });
    const privBefore = mem.listProfiles({ groupId: 'private' }).find((p) => p.userId === '53002');
    assert.equal(privBefore.dmSummarySource, 'llm');
    assert.equal(privBefore.dmRelationSource, 'llm');

    mem.upsertProfile({
      groupId: '10086',
      userId: '53002',
      nickname: '新私聊友',
      summary: '群里新认识的朋友',
      dmRelation: privBefore.dmRelation,
      dmSummary: privBefore.dmSummary,
    });
    const grpAfter = mem.listProfiles({ groupId: '10086' }).find((p) => p.userId === '53002');
    const privAfter = mem.listProfiles({ groupId: 'private' }).find((p) => p.userId === '53002');
    assert.equal(grpAfter.dmSummarySource, 'llm', '群页保存未修改的私聊摘要不应污染群行 dm_summary_source 为 manual');
    assert.equal(grpAfter.dmRelationSource, 'llm', '群页保存未修改的私聊关系不应污染群行 dm_relation_source 为 manual');
    assert.equal(privAfter.dmSummarySource, 'llm', '私聊权威行 dm_summary_source 应保持 llm');

    // Editing dmSummary explicitly still marks manual on both rows
    mem.upsertProfile({
      groupId: '10086',
      userId: '53002',
      dmSummary: '主人手动改写的私聊专属摘要',
    });
    const grpManual = mem.listProfiles({ groupId: '10086' }).find((p) => p.userId === '53002');
    const privManual = mem.listProfiles({ groupId: 'private' }).find((p) => p.userId === '53002');
    assert.equal(grpManual.dmSummarySource, 'manual');
    assert.equal(privManual.dmSummarySource, 'manual');

    mem.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// 5. Frontend contract: dedicated private consolidation button in DM card & clearer flush toast
{
  const memJs = fs.readFileSync(path.resolve('public/views/memory.js'), 'utf8');
  const auditJs = fs.readFileSync(path.resolve('public/views/memory-audit-wiki.js'), 'utf8');
  assert.ok(memJs.includes('id="memConsolidateDmBtn"'), '私聊专属记忆区必须提供独立的整理私聊画像按钮');
  assert.ok(memJs.includes('⚡ 整理私聊画像') && memJs.includes('⚡ 整理群聊画像'), '群聊与私聊画像整理按钮文案应明确区分作用域');
  assert.ok(memJs.includes("const dmGroupId = String(prof.groupId || '').toLowerCase().startsWith('wechat:') ? 'wechat:private' : 'private';"), '私聊整理按钮与私聊事实写入应按平台区分 private 与 wechat:private');
  assert.ok(memJs.includes("scope: `${dmGroupId}:${prof.userId}`"), '添加私聊事实时应复用 dmGroupId 兼容微信私聊');
  assert.ok(auditJs.includes('r.deepConsolidated') && auditJs.includes('r.deepPendingProfiles'), '消化积压 Toast 应反馈 AI 深度画像整理数与剩余待消化数');
}

console.log('✅ test-memory-flush-and-private-consolidate passed');
