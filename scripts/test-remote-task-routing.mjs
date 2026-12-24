import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  createRemoteTaskRunner,
  parseRemoteTaskCommand,
} from '../src/remote-task-runner.js';
import {
  DEFAULT_RESUME_PLACEHOLDER_TEXT,
  DispatchNotice,
  chooseRemoteTaskSession,
  detectDesktopIntervention,
  selectReusableCandidates,
} from '../src/remote-task-routing.js';

test('SmartRouting-1: 扩展命令解析（新建/继续/续派/T编号/状态过滤/帮助/模型前后缀组合）与旧指令零回归', () => {
  assert.deepEqual(parseRemoteTaskCommand('/agy 新建 写个端口巡检脚本'), {
    kind: 'dispatch',
    taskText: '写个端口巡检脚本',
    modelOverride: '',
    isSlash: true,
    fresh: true,
  });
  assert.deepEqual(parseRemoteTaskCommand('/agy --flash new 写个端口巡检脚本'), {
    kind: 'dispatch',
    taskText: '写个端口巡检脚本',
    modelOverride: 'flash',
    isSlash: true,
    fresh: true,
  });
  assert.deepEqual(parseRemoteTaskCommand('/agy 新建 --flash-lite 测一下'), {
    kind: 'dispatch',
    taskText: '测一下',
    modelOverride: 'flash_lite',
    isSlash: true,
    fresh: true,
  });
  assert.deepEqual(parseRemoteTaskCommand('/agy 继续 T2 顺便补一下单测'), {
    kind: 'dispatch',
    taskText: '顺便补一下单测',
    modelOverride: '',
    isSlash: true,
    refTaskId: 'T2',
  });
  assert.deepEqual(parseRemoteTaskCommand('#agy 续派 3'), {
    kind: 'dispatch',
    taskText: DEFAULT_RESUME_PLACEHOLDER_TEXT,
    modelOverride: '',
    isSlash: false,
    refTaskId: 'T3',
  });
  assert.deepEqual(parseRemoteTaskCommand('/agy T5 再跑一遍校验'), {
    kind: 'dispatch',
    taskText: '再跑一遍校验',
    modelOverride: '',
    isSlash: true,
    refTaskId: 'T5',
  });
  // 无编号的 "/agy 继续" 交给智能路由作为明确续接短语直通最近任务
  assert.deepEqual(parseRemoteTaskCommand('/agy 继续'), {
    kind: 'dispatch',
    taskText: '继续',
    modelOverride: '',
    isSlash: true,
  });
  assert.deepEqual(parseRemoteTaskCommand('/agy 状态 T2'), {
    kind: 'status',
    taskId: 'T2',
    isSlash: true,
  });
  assert.deepEqual(parseRemoteTaskCommand('/agy 列表'), {
    kind: 'status',
    isSlash: true,
  });
  assert.deepEqual(parseRemoteTaskCommand('/agy 取消 4'), {
    kind: 'cancel',
    taskId: 'T4',
    isSlash: true,
  });
  assert.deepEqual(parseRemoteTaskCommand('/agy 帮助'), {
    kind: 'help',
    isSlash: true,
  });
});

test('SmartRouting-2: 候选会话严格按来源会话与发起人隔离、同 conversationId 去重及 TTL 过滤', () => {
  const now = 1_800_000_000_000;
  const tasks = [
    {
      taskId: 'T1', rootTaskId: 'T1', originKey: 'qq:group:519797488', userId: '10001',
      conversationId: 'conv-a', subject: '修复登录接口', taskText: '修复登录接口',
      model: 'pro', status: 'completed', createdAt: now - 3600_000, finishedAt: now - 3500_000,
    },
    {
      taskId: 'T2', rootTaskId: 'T1', originKey: 'qq:group:519797488', userId: '10001',
      conversationId: 'conv-a', subject: '修复登录接口', taskText: '补一下登录单测',
      model: 'pro', status: 'completed', createdAt: now - 1200_000, finishedAt: now - 1100_000,
    },
    {
      // 其他群不可跨群泄露
      taskId: 'T3', rootTaskId: 'T3', originKey: 'qq:group:999999', userId: '10001',
      conversationId: 'conv-other-group', subject: '别的群任务', taskText: '别的群任务',
      model: 'pro', status: 'completed', createdAt: now - 600_000, finishedAt: now - 500_000,
    },
    {
      // 超过 24 小时自动淘汰
      taskId: 'T4', rootTaskId: 'T4', originKey: 'qq:group:519797488', userId: '10001',
      conversationId: 'conv-old', subject: '前天的旧任务', taskText: '前天的旧任务',
      model: 'pro', status: 'completed', createdAt: now - 30 * 3600_000, finishedAt: now - 29 * 3600_000,
    },
  ];

  const cands = selectReusableCandidates(tasks, {
    originKey: 'group:519797488',
    userId: '10001',
    now,
  });
  assert.equal(cands.length, 1);
  assert.equal(cands[0].taskId, 'T2');
  assert.equal(cands[0].rootTaskId, 'T1');
  assert.equal(cands[0].conversationId, 'conv-a');
  assert.equal(cands[0].latest, true);

  // 显式按根编号 T1 也能定位到该会话线程
  const byRoot = selectReusableCandidates(tasks, {
    originKey: 'qq:group:519797488',
    userId: '10001',
    refTaskId: 'T1',
    now,
  });
  assert.equal(byRoot.length, 1);
  assert.equal(byRoot[0].conversationId, 'conv-a');

  // 跨群显式指定 T3 被严格拒绝
  const crossRef = selectReusableCandidates(tasks, {
    originKey: 'qq:group:519797488',
    userId: '10001',
    refTaskId: 'T3',
    now,
  });
  assert.equal(crossRef.length, 0);
});

test('SmartRouting-3: 五级分流策略（0-Token 续接短语、同名直通、轻量模型匹配/NEW/ASK、敏感信息零暴露）', async () => {
  const now = Date.now();
  const candidates = [
    {
      taskId: 'T2', rootTaskId: 'T2', conversationId: 'conv-secret-id-2',
      subject: '重构支付回调模块', goal: '重构支付回调模块',
      model: 'pro', status: 'completed', time: now - 60_000, latest: true,
    },
    {
      taskId: 'T1', rootTaskId: 'T1', conversationId: 'conv-secret-id-1',
      subject: '优化首页加载速度', goal: '优化首页加载速度',
      model: 'pro', status: 'completed', time: now - 300_000, latest: false,
    },
  ];

  // 1) 明确续接短语 0-Token 直通，不调用路由器
  let llmCalls = 0;
  const rFollow = await chooseRemoteTaskSession({
    op: { taskText: '还是不行，再试一次' },
    candidates,
    routerFn: async () => { llmCalls += 1; return { choice: 'NEW' }; },
    now,
  });
  // 包含两个短语未整体匹配 FOLLOW_PHRASE_RE，会走 router；单短语「还是不行」则 0-Token 直通
  assert.equal(llmCalls, 1);
  assert.equal(rFollow.action, 'new');

  llmCalls = 0;
  const rExactFollow = await chooseRemoteTaskSession({
    op: { taskText: '还是不行' },
    candidates,
    routerFn: async () => { llmCalls += 1; return { choice: 'NEW' }; },
    now,
  });
  assert.equal(llmCalls, 0);
  assert.equal(rExactFollow.action, 'resume');
  assert.equal(rExactFollow.chosen.taskId, 'T2');
  assert.equal(rExactFollow.reason, 'follow_phrase');

  // 2) 轻量模型命中 T1，且输入不包含 conversationId
  let capturedInput = '';
  const rLlmMatch = await chooseRemoteTaskSession({
    op: { taskText: '顺便给首屏图片也加上懒加载' },
    candidates,
    routerFn: async ({ userPrompt }) => {
      capturedInput = userPrompt;
      return { choice: 'T1' };
    },
    now,
  });
  assert.equal(rLlmMatch.action, 'resume');
  assert.equal(rLlmMatch.chosen.taskId, 'T1');
  assert.equal(capturedInput.includes('conv-secret-id'), false, '绝不向分流器暴露 conversationId');

  // 3) 轻量模型返回 ASK -> 抛出 DispatchNotice 列出候选编号
  await assert.rejects(
    () => chooseRemoteTaskSession({
      op: { taskText: '把上面那个再改一下' },
      candidates,
      routerFn: async () => ({ choice: 'ASK' }),
      now,
    }),
    (err) => err instanceof DispatchNotice && err.message.includes('T2') && err.message.includes('T1'),
  );

  // 4) 无路由器且文本含明显指代词 -> 安全追问，不盲目新建
  await assert.rejects(
    () => chooseRemoteTaskSession({
      op: { taskText: '把刚才那个参数改大一点' },
      candidates,
      now,
    }),
    (err) => err instanceof DispatchNotice && err.message.includes('继续 T编号'),
  );
});

test('SmartRouting-4: 端到端续接复用原 conversationId（零新建/不耗预热槽/保留根标题/继承污染态/重启后可续接）', async () => {
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-smart-'));
  const sent = [];
  const turnCalls = [];
  let standbyCreated = 0;

  try {
    const runner = createRemoteTaskRunner({
      stateDir: tmpState,
      getCfg: () => ({
        ownerQQ: '10001',
        semanticAux: { enabled: true },
        remoteTask: { enabled: true, model: 'pro', smartRouting: true },
      }),
      sendToQQ: async (key, msg) => { sent.push({ key, msg }); return true; },
      semanticAux: {
        chatJson: async () => ({ choice: 'T1' }),
      },
      inspectDesktopInputFn: () => false,
      createStandbyCascadeFn: async () => {
        standbyCreated += 1;
        return {
          ok: true,
          cascadeId: `stby-conv-${standbyCreated}`,
          cascadeConfig: { plannerConfig: { requestedModel: { model: 'MODEL_PRO' } } },
          resolvedModelId: 'pro',
          createdAt: Date.now(),
        };
      },
      executeClientLsTurnFn: async (opts) => {
        turnCalls.push(opts);
        opts.onConversationId?.(opts.conversationId || 'fresh-conv-1');
        return {
          conversationId: opts.conversationId || 'fresh-conv-1',
          model: opts.model,
          response: `完成：${opts.conversationId}`,
        };
      },
    });

    await runner.prewarmStandby('pro');
    assert.equal(standbyCreated, 1);

    // 第 1 轮：群聊新建任务 T1（自带 group_origin 污点）
    await runner.tryHandleIncomingMessage({
      key: 'qq:group:519797488',
      kind: 'group',
      incomingChannel: 'qq',
      userId: '10001',
      plainContent: '/agy 排查定时任务为什么重复触发',
      isOwner: true,
    });
    for (let i = 0; i < 30; i += 1) {
      if (runner.getStatusSnapshot().tasks[0]?.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(turnCalls.length, 1);
    assert.equal(turnCalls[0].conversationId, 'stby-conv-1');
    assert.equal(turnCalls[0].standbyBootstrap, true);
    assert.equal(standbyCreated, 2, '新建后后台补 1 个备用槽');

    // 第 2 轮：同一群续派 -> semanticAux 返回 T1 -> 直接复用 stby-conv-1，不消耗预热槽！
    await runner.tryHandleIncomingMessage({
      key: 'qq:group:519797488',
      kind: 'group',
      incomingChannel: 'qq',
      userId: '10001',
      plainContent: '/agy 顺便加个防重入锁和单元测试',
      isOwner: true,
    });
    for (let i = 0; i < 30; i += 1) {
      if (runner.getStatusSnapshot().tasks[0]?.taskId === 'T2' && runner.getStatusSnapshot().tasks[0]?.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(turnCalls.length, 2);
    assert.equal(turnCalls[1].conversationId, 'stby-conv-1', '必须复用 T1 的原会话 ID');
    assert.equal(turnCalls[1].standbyBootstrap, false, '续接不得走 standbyBootstrap');
    assert.equal(standbyCreated, 2, '续接不得消耗备用预热槽');
    assert.match(turnCalls[1].customTitle, /\[QQ任务#T1\] 排查定时任务为什么重复触发/, '侧栏标题应保持根任务主题');
    assert.match(turnCalls[1].promptText, /反重力远程任务续派 #T2（延续 #T1）/);
    assert.ok(sent.some((s) => s.msg.includes('🔗 已接单 [T2]（续接 T1 · pro）')));

    const t2Snap = runner.getStatusSnapshot().tasks.find((t) => t.taskId === 'T2');
    assert.equal(t2Snap.rootTaskId, 'T1');
    assert.equal(t2Snap.parentTaskId, 'T1');
    assert.equal(t2Snap.reusedConversation, true);
    assert.ok(t2Snap.taintReasons.includes('parent_tainted'));

    // 第 3 轮：显式 /agy 新建 -> 强制新开会话
    await runner.tryHandleIncomingMessage({
      key: 'qq:group:519797488',
      kind: 'group',
      incomingChannel: 'qq',
      userId: '10001',
      plainContent: '/agy 新建 整理一下服务器磁盘空间',
      isOwner: true,
    });
    for (let i = 0; i < 30; i += 1) {
      if (runner.getStatusSnapshot().tasks[0]?.taskId === 'T3' && runner.getStatusSnapshot().tasks[0]?.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(turnCalls.length, 3);
    assert.equal(turnCalls[2].conversationId, 'stby-conv-2');
    assert.equal(turnCalls[2].standbyBootstrap, true);

    // 模拟重启：重新创建 runner，从 stateDir 加载历史，仍能用 `/agy 继续 T1` 续接 stby-conv-1
    runner.flushState();
    const turnCallsAfterRestart = [];
    const runner2 = createRemoteTaskRunner({
      stateDir: tmpState,
      getCfg: () => ({ ownerQQ: '10001', remoteTask: { enabled: true, model: 'pro' } }),
      sendToQQ: async () => true,
      inspectDesktopInputFn: () => false,
      executeClientLsTurnFn: async (opts) => {
        turnCallsAfterRestart.push(opts);
        return { conversationId: opts.conversationId, model: opts.model, response: '重启后续接成功' };
      },
    });
    await runner2.tryHandleIncomingMessage({
      key: 'qq:group:519797488',
      kind: 'group',
      incomingChannel: 'qq',
      userId: '10001',
      plainContent: '/agy 继续 T1 帮我提交代码',
      isOwner: true,
    });
    for (let i = 0; i < 30; i += 1) {
      if (turnCallsAfterRestart.length > 0 && runner2.getStatusSnapshot().tasks[0]?.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(turnCallsAfterRestart.length, 1);
    assert.equal(turnCallsAfterRestart[0].conversationId, 'stby-conv-1');
  } finally {
    fs.rmSync(tmpState, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
});

test('SmartRouting-5: 同会话并发续派自动串行排队，且排队中途可安全取消', async () => {
  const sent = [];
  const executionOrder = [];
  let releaseT1;
  const gateT1 = new Promise((r) => { releaseT1 = r; });

  const runner = createRemoteTaskRunner({
    getCfg: () => ({ ownerQQ: '10001', remoteTask: { enabled: true, model: 'pro' } }),
    sendToQQ: async (key, msg) => { sent.push({ key, msg }); return true; },
    inspectDesktopInputFn: () => false,
    createStandbyCascadeFn: async () => ({
      ok: true,
      cascadeId: 'conv-queue-1',
      cascadeConfig: { plannerConfig: { requestedModel: { model: 'MODEL_PRO' } } },
      resolvedModelId: 'pro',
      createdAt: Date.now(),
    }),
    executeClientLsTurnFn: async (opts) => {
      const m = /#T(\d+)/.exec(opts.promptText);
      const label = m ? `T${m[1]}` : 'unknown';
      executionOrder.push(`start:${label}`);
      opts.onConversationId?.(opts.conversationId);
      if (label === 'T1') await gateT1;
      executionOrder.push(`end:${label}`);
      return { conversationId: opts.conversationId, model: opts.model, response: `${label} ok` };
    },
  });

  await runner.prewarmStandby('pro');
  await runner.tryHandleIncomingMessage({
    key: 'qq:private:10001',
    kind: 'private',
    incomingChannel: 'qq',
    userId: '10001',
    plainContent: '/agy 编译并跑完整回归',
    isOwner: true,
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(executionOrder, ['start:T1']);

  // T1 还在跑时，续派 T2 与 T3 到同一会话
  await runner.tryHandleIncomingMessage({
    key: 'qq:private:10001',
    kind: 'private',
    incomingChannel: 'qq',
    userId: '10001',
    plainContent: '/agy 继续 T1 顺便打包补丁',
    isOwner: true,
  });
  await runner.tryHandleIncomingMessage({
    key: 'qq:private:10001',
    kind: 'private',
    incomingChannel: 'qq',
    userId: '10001',
    plainContent: '/agy 继续 T1 生成变更说明',
    isOwner: true,
  });
  await new Promise((r) => setTimeout(r, 20));

  // T2、T3 都必须处于排队状态，绝不能与 T1 并发进入同一会话
  assert.deepEqual(executionOrder, ['start:T1']);
  assert.ok(sent.some((s) => s.msg.includes('⏳ 已排队 [T2]（续接 T1')));

  // 取消正在排队的 T2
  await runner.tryHandleIncomingMessage({
    key: 'qq:private:10001',
    kind: 'private',
    incomingChannel: 'qq',
    userId: '10001',
    plainContent: '/agy 取消 T2',
    isOwner: true,
  });

  // 放行 T1 后，应跳过已取消的 T2，直接串行执行 T3
  releaseT1();
  for (let i = 0; i < 40; i += 1) {
    const t3 = runner.getStatusSnapshot().tasks.find((t) => t.taskId === 'T3');
    if (t3?.status === 'completed') break;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.deepEqual(executionOrder, ['start:T1', 'end:T1', 'start:T3', 'end:T3']);
  assert.equal(runner.getStatusSnapshot().tasks.find((t) => t.taskId === 'T2')?.status, 'cancelled');
});

test('SmartRouting-6: 桌面端人工介入隐私检测（群聊硬拦截、私聊自动续派要求显式确认、私聊显式 T编号放行）', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-desktop-'));
  try {
    // 构造真实 transcript.jsonl 验证 detectDesktopIntervention
    const logDir = path.join(tmpHome, '.gemini', 'antigravity', 'brain', 'conv-clean', '.system_generated', 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(
      path.join(logDir, 'transcript.jsonl'),
      `${JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>\n【来自 QQ 的反重力原生极速远程任务 #T1】\n任务内容\n</USER_REQUEST>' })}\n`,
      'utf8',
    );
    assert.equal(detectDesktopIntervention('conv-clean', tmpHome), false);

    const dirtyDir = path.join(tmpHome, '.gemini', 'antigravity', 'brain', 'conv-dirty', '.system_generated', 'logs');
    fs.mkdirSync(dirtyDir, { recursive: true });
    fs.writeFileSync(
      path.join(dirtyDir, 'transcript.jsonl'),
      [
        JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>\n【来自 QQ 的反重力原生极速远程任务 #T1】\n任务内容\n</USER_REQUEST>' }),
        JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>\n我在桌面端顺手贴了一段私人密钥让你帮我查\n</USER_REQUEST>' }),
      ].join('\n') + '\n',
      'utf8',
    );
    assert.equal(detectDesktopIntervention('conv-dirty', tmpHome), true);

    const sent = [];
    let executedCount = 0;
    const runner = createRemoteTaskRunner({
      homeDir: tmpHome,
      getCfg: () => ({ ownerQQ: '10001', remoteTask: { enabled: true, model: 'pro' } }),
      sendToQQ: async (key, msg) => { sent.push({ key, msg }); return true; },
      executeClientLsTurnFn: async (opts) => {
        executedCount += 1;
        opts.onConversationId?.('conv-dirty');
        return { conversationId: 'conv-dirty', model: opts.model, response: 'ok' };
      },
    });

    // 群聊 T1 完成后，模拟会话里已有桌面输入 -> 群聊即使显式 /agy 继续 T1 也硬拦截
    await runner.tryHandleIncomingMessage({
      key: 'qq:group:519797488',
      kind: 'group',
      incomingChannel: 'qq',
      userId: '10001',
      plainContent: '/agy 查一下日志',
      isOwner: true,
    });
    for (let i = 0; i < 20; i += 1) {
      if (runner.getStatusSnapshot().tasks[0]?.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(executedCount, 1);

    await runner.tryHandleIncomingMessage({
      key: 'qq:group:519797488',
      kind: 'group',
      incomingChannel: 'qq',
      userId: '10001',
      plainContent: '/agy 继续 T1 再看看',
      isOwner: true,
    });
    assert.equal(executedCount, 1, '群聊存在桌面输入时必须拦截续接');
    assert.ok(sent.at(-1).msg.includes('已有桌面端人工输入'));

    // 私聊场景：自动续接提示确认，显式 `/agy 继续 T2` 放行
    await runner.tryHandleIncomingMessage({
      key: 'qq:private:10001',
      kind: 'private',
      incomingChannel: 'qq',
      userId: '10001',
      plainContent: '/agy 私聊排查一下脚本',
      isOwner: true,
    });
    for (let i = 0; i < 20; i += 1) {
      if (runner.getStatusSnapshot().tasks[0]?.taskId === 'T2' && runner.getStatusSnapshot().tasks[0]?.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(executedCount, 2);

    await runner.tryHandleIncomingMessage({
      key: 'qq:private:10001',
      kind: 'private',
      incomingChannel: 'qq',
      userId: '10001',
      plainContent: '/agy 继续',
      isOwner: true,
    });
    assert.equal(executedCount, 2, '私聊隐式自动续接发现桌面输入时应先要求明确指定 T编号');
    assert.ok(sent.at(-1).msg.includes('继续 T2'));

    await runner.tryHandleIncomingMessage({
      key: 'qq:private:10001',
      kind: 'private',
      incomingChannel: 'qq',
      userId: '10001',
      plainContent: '/agy 继续 T2 好的就接着这个会话做',
      isOwner: true,
    });
    for (let i = 0; i < 20; i += 1) {
      if (executedCount === 3) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(executedCount, 3, '私聊显式指定 T编号后应允许续接');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
});

test('SmartRouting-7: agy-cli 模式续接自动透传 conversationId', async () => {
  const cliCalls = [];
  const runner = createRemoteTaskRunner({
    getCfg: () => ({
      ownerQQ: '10001',
      agy: { backendMode: 'agy-cli', model: 'gemini-4-neon-medium' },
      remoteTask: { enabled: true, model: 'pro' },
    }),
    sendToQQ: async () => true,
    executeAgyCliTurnFn: async (opts) => {
      cliCalls.push(opts);
      const cid = opts.conversationId || 'cli-conv-99';
      opts.onConversationId?.(cid);
      return { conversationId: cid, response: 'cli done', aborted: false };
    },
  });

  await runner.tryHandleIncomingMessage({
    key: 'qq:private:10001',
    kind: 'private',
    incomingChannel: 'qq',
    userId: '10001',
    plainContent: '/agy 统计代码行数',
    isOwner: true,
  });
  for (let i = 0; i < 20; i += 1) {
    if (runner.getStatusSnapshot().tasks[0]?.status === 'completed') break;
    await new Promise((r) => setTimeout(r, 10));
  }

  await runner.tryHandleIncomingMessage({
    key: 'qq:private:10001',
    kind: 'private',
    incomingChannel: 'qq',
    userId: '10001',
    plainContent: '/agy 继续',
    isOwner: true,
  });
  for (let i = 0; i < 20; i += 1) {
    if (runner.getStatusSnapshot().tasks[0]?.taskId === 'T2' && runner.getStatusSnapshot().tasks[0]?.status === 'completed') break;
    await new Promise((r) => setTimeout(r, 10));
  }

  assert.equal(cliCalls.length, 2);
  assert.equal(cliCalls[0].conversationId, '');
  assert.equal(cliCalls[1].conversationId, 'cli-conv-99');
});
