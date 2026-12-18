/** Start the configured transport launchers without delaying bridge readiness. */
export function startBridgeTransportLaunchers({ cfg, bot, onebotLauncher, wechatLauncher, whaleWechatAdapter, log }) {
  if (cfg.onebotLauncher?.enabled && cfg.onebotLauncher?.executablePath) {
    onebotLauncher.start({ manual: false }).catch((err) => {
      log(`[onebot-launcher] 自动拉起协议端失败: ${err?.message ?? err}`);
    });
  }

  if (cfg.wechat?.enabled && cfg.wechat?.autoStart) {
    wechatLauncher.start({ manual: false }).catch((err) => {
      log(`[wechat] 自动拉起微信本地桥失败: ${err?.message ?? err}`);
    });
  }
  if (cfg.wechat?.whaleWebhook?.enabled && cfg.wechat?.whaleWebhook?.managedLauncher?.autoStart) {
    whaleWechatAdapter.launcher.start({ manual: false, consolePort: cfg.consolePort }).catch((err) => {
      log(`[whale-launcher] 自动托管拉起微信 4.x 外部桥失败: ${err?.message ?? err}`);
    });
  }

  if (cfg.onebot?.mode !== 'ws-reverse') {
    bot.connect().catch((error) => {
      log(`OneBot 首次正向连接未成功（将在后台自动重连，也可在控制台切换接入方式）: ${error?.message ?? error}`);
    });
  } else {
    log('正在等待 OneBot 机器人通过反向 WebSocket 连入...');
  }
}
