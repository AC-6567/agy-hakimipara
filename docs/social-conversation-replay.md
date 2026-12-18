# 群聊拟人化离线回放（#104 第一阶段）

```sh
node scripts/social-conversation-replay.mjs
node scripts/social-conversation-replay.mjs --json
node scripts/proactive-topic-preview.mjs
node --test scripts/test-social-conversation-replay.mjs scripts/test-proactive-topic-preview.mjs
```

回放用仓库内置的合成会话和固定时间，显示话题入选及略过原因，并用同款 `planSocialTimeline` 将固定草稿合并或分条。引用是首条气泡的预览元数据，不会生成发送请求。

`proactive-topic-preview.mjs` 是 #103 的第一阶段：演示冷场暂缓、冷却后可重新考虑、明确边界仍拦截，以及不越过免打扰。兴趣候选须有不同日期、同一会话的直接用户证据；不改变已有角色卡、兴趣或主动搭话设置。两个入口均不读真实会话、不写状态、不调用模型、不调度或发送消息。回放的话题候选由用例预设，不是线上自动长出习惯或兴趣。

控制台「管理员私聊主动搭话」中的「主动搭话 · 合成场景预览」也可查看固定结果。它不会读取真实会话，也不会触发立即唤醒。
