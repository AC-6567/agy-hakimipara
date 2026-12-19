# Discord 与 Telegram 文本接入

源码安装后先执行 `npm ci`，重启桥接服务。在控制台「群聊与权限」打开对应的 Bot 标签页。两个平台默认关闭，可以同时启用，无需开启通用 Webhook。

## Discord

1. 在 [Developer Portal](https://discord.com/developers/applications) 创建应用，在 Bot 页获取机器人 Token。使用安装链接将 Bot 加入服务器，允许查看目标频道、发送消息。在子区中使用时还需要子区发送权限。
2. 在 Discord 开发者模式下复制目标频道或子区 ID。每个子区独立授权。可另填服务器 ID 限定范围。
3. 默认只在群里直接提及机器人或可识别为回复机器人时处理消息。如果要处理所有群文本，请先在开发者页面开启 Message Content Intent，再关闭控制台的「群聊仅响应提及或回复」。参考 [Gateway 文档](https://docs.discord.com/developers/events/gateway)。

## Telegram

1. 通过 [@BotFather](https://t.me/BotFather) 创建独立 Bot，复制 Token。使用长轮询，不要让其他程序同时轮询同一 Bot。检测到已有 Webhook 时会停止接入并保留原设置。
2. 私聊请先向 Bot 发送消息。群聊填入带负号的群 ID，可在群中使用 `/ask@机器人用户名 你好` 或回复 Bot。隐私模式会限制 Bot 收到的群消息，详见 [Telegram FAQ](https://core.telegram.org/bots/faq)。
3. 有需要时可填写 HTTP 代理，例如 `http://127.0.0.1:7890`。

## 验证与停用

- 点击「测试 Token」仅验证身份，不会保存或发送消息。开启私聊需填写允许的用户数字 ID。群组或频道白名单允许该会话的所有成员触发，私聊白名单不限制群成员。
- 开启后点击「保存并应用」，稍后刷新状态。用允许的账号发送一条普通文本，检查回复是否回到原会话。AI 引擎需已就绪，角色可以选择静默。每个平台每分钟最多接收 20 条合格消息，最多同时处理或排队 8 条，超限的消息会跳过。
- 按平台、机器人、私聊或群组及话题区分会话。沿用当前角色，不注入共享记忆。此版本仅处理文本，不支持主动推送和媒体。
- 凭据以明文保存于数据目录的 `state/discord-bot.json` 和 `state/telegram-bot.json`。不要分享这些文件。保存时留空保留原 Token。关闭启用开关、勾选清除 Token 并保存可移除本地凭据。
