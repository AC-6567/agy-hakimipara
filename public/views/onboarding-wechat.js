// ── 微信双通道与 4.x 外部桥接入面板逻辑（自 onboarding.js 拆分） ──────────────
function renderWechatDualPanel(data, { fillForm = false } = {}) {
  const cfg = data?.config || {};
  const health = data?.health || {};
  const whale = data?.whale || null;
  const st = data?.status || {};
  const logs = Array.isArray(data?.logs) ? data.logs : [];

  const connBadge = document.getElementById('wxDualConnBadge');
  if (connBadge) {
    if (whale?.online) {
      const kindTag = whale.bridgeKind === 'linux-docker' ? 'Docker 桥' : '4.x 桥';
      connBadge.textContent = `已在线 (${whale.account || kindTag})`;
      connBadge.className = 'pill g';
    } else if (health.connected) {
      connBadge.textContent = `已在线 (${health.nickname || cfg.selfName || '微信'})`;
      connBadge.className = 'pill g';
    } else if (cfg.enabled || whale?.config?.enabled) {
      connBadge.textContent = whale?.config?.enabled ? '等待微信 4.x 桥心跳' : '等待微信桥连入';
      connBadge.className = 'pill y';
    } else {
      connBadge.textContent = '未启用';
      connBadge.className = 'pill';
    }
  }
  const wsUrlEl = document.getElementById('wxDualWsUrl');
  const nextWsUrl = String(health.wsUrl || cfg.wsUrl || '').trim();
  if (wsUrlEl && nextWsUrl) {
    wsUrlEl.textContent = nextWsUrl;
  }

  const procBadge = document.getElementById('wxDualProcBadge');
  if (procBadge) {
    if (st.running) {
      procBadge.textContent = `进程运行中 (PID ${st.pid || '?'})`;
      procBadge.className = 'pill g';
    } else if (st.lastError) {
      procBadge.textContent = '启动异常';
      procBadge.className = 'pill y';
    } else {
      procBadge.textContent = '未启动';
      procBadge.className = 'pill';
    }
  }

  const logBox = document.getElementById('wxDualLogs');
  if (logBox) {
    if (logs.length) {
      logBox.textContent = logs.map((l) => {
        const t = l.ts ? new Date(l.ts).toLocaleTimeString('zh-CN', { hour12: false }) : '';
        return `[${t}][${l.stream || 'out'}] ${l.text}`;
      }).join('\n');
      logBox.scrollTop = logBox.scrollHeight;
    } else {
      logBox.textContent = '暂无微信 3.9 通道日志（点击「一键启动 3.9 通道」即可在后台接管输出）。';
    }
  }

  if (fillForm || !wxDualFormLoaded) {
    const firstDualLoad = !wxDualFormLoaded;
    wxDualFormLoaded = true;
    const enabledEl = document.getElementById('wxDualEnabled');
    if (enabledEl) enabledEl.checked = cfg.enabled === true;
    const autoEl = document.getElementById('wxDualAutoStart');
    if (autoEl) autoEl.checked = cfg.autoStart === true;
    const nameEl = document.getElementById('wxDualSelfName');
    if (nameEl && cfg.selfName !== undefined) nameEl.value = String(cfg.selfName || '');
    const watchEl = document.getElementById('wxDualWatch');
    if (watchEl && cfg.watch !== undefined) watchEl.value = String(cfg.watch || '');
    const ownerWxEl = document.getElementById('wxDualOwnerId');
    if (ownerWxEl && cfg.ownerWechatId !== undefined) ownerWxEl.value = String(cfg.ownerWechatId || '');
    if (firstDualLoad && (cfg.enabled === true || health.connected || st.running)) {
      const legacyDet = document.getElementById('wxLegacy39BridgeDetails');
      if (legacyDet) legacyDet.open = true;
    }
  }
  if (whale) {
    renderWhaleWechatPanel(whale, { fillForm });
  }
}

let wxDiscoveredPage = 1;
let wxDiscoveredRequest = 0;
let wxDiscoveredSearchTimer;

function renderWechatDiscoveredChats({ discoveredChats: discovered, total, page, pageSize }, query) {
  const discBox = document.getElementById('wxDualDiscoveredBox');
  const discList = document.getElementById('wxDualDiscoveredList');
  const discSum = document.getElementById('wxDualDiscoveredSummary');
  if (discBox && discList) {
    discBox.hidden = false;
    const pageCount = Math.max(1, Math.ceil(total / pageSize));
    const prev = document.getElementById('wxDualDiscoveredPrev');
    const next = document.getElementById('wxDualDiscoveredNext');
    const pageLabel = document.getElementById('wxDualDiscoveredPage');
    if (prev) prev.disabled = page <= 1;
    if (next) next.disabled = page >= pageCount;
    if (pageLabel) pageLabel.textContent = `${page} / ${pageCount} 页`;
    if (!discovered.length) {
      if (discSum) {
        discSum.textContent = query ? '没有匹配的微信会话' : '暂无已识别微信会话';
      }
      discList.innerHTML = query
        ? '<div class="meta u-m-0">试试其他名称或 ID。</div>'
        : '<div class="meta u-m-0">同步联系人或收到首条消息后，即可在这里查看和授权。</div>';
    } else {
      const wlCount = discovered.filter((c) => c.whitelisted).length;
      if (discSum) discSum.textContent = `共 ${total} 个会话 · 本页已放行 ${wlCount} 个`;
      discList.innerHTML = discovered.map((c) => {
        const kindTag = c.isGroup ? '群聊' : '私聊';
        const statusCls = c.whitelisted ? (c.isOwner ? 'pill g' : 'pill b') : 'pill';
        const statusTxt = c.isOwner ? (c.whitelisted ? '主人 · 已放行' : '主人 · 未放行') : (c.whitelisted ? '已放行' : '未放行');
        const wlBtnTxt = c.whitelisted ? '移出白名单' : '加入白名单';
        const ownerBtn = !c.isGroup
          ? `<button type="button" class="small" data-wx-set-owner="${esc(c.id)}" data-wx-name="${esc(c.name)}" ${c.isOwner ? 'disabled' : ''}>${c.isOwner ? '当前主人' : '设为主人'}</button>`
          : '';
        return `<div class="wx-discovered-row">`
          + `<div class="wx-discovered-meta">`
          + `<span class="wx-discovered-name" title="${esc(c.name)}">${esc(c.name)}</span>`
          + `<span class="meta u-m-0">${kindTag} · <code>${esc(c.id)}</code></span>`
          + `<span class="${statusCls}">${statusTxt}</span>`
          + `</div>`
          + `<div class="wx-discovered-actions">`
          + `<button type="button" class="small${c.whitelisted ? '' : ' primary'}" data-wx-toggle-wl="${esc(c.id)}" data-wx-group="${c.isGroup ? '1' : '0'}" data-wx-allow="${c.whitelisted ? '1' : '0'}" ${c.isOwner ? (c.whitelisted ? 'disabled title="主人自动放行"' : 'disabled title="主人目前未放行，请检查权限设置"') : ''}>${wlBtnTxt}</button>`
          + ownerBtn
          + `</div></div>`;
      }).join('');

      discList.querySelectorAll('[data-wx-toggle-wl]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const rawId = String(btn.dataset.wxToggleWl || '').trim();
          const isGroup = btn.dataset.wxGroup === '1';
          const isOn = btn.dataset.wxAllow === '1';
          if (!rawId) return;
          btn.disabled = true;
          try {
            const cur = await api('/api/whitelist');
            const allow = cur?.allow || { groups: [], private: [] };
            const groups = Array.isArray(allow.groups) ? allow.groups.map(String) : [];
            const priv = Array.isArray(allow.private) ? allow.private.map(String) : [];
            const scoped = `wechat:${isGroup ? 'group' : 'private'}:${rawId}`;
            const matches = (entry) => {
              const s = String(entry || '').trim();
              if (s === rawId || s === scoped) return true;
              const m = /^(qq|wechat):(?:(group|private):)?(\d+)$/i.exec(s);
              return Boolean(m && m[1].toLowerCase() === 'wechat' && m[3] === rawId);
            };
            const nextGroups = isGroup
              ? (isOn ? groups.filter((x) => !matches(x)) : (groups.some(matches) ? groups : [...groups, scoped]))
              : groups;
            const nextPriv = !isGroup
              ? (isOn ? priv.filter((x) => !matches(x)) : (priv.some(matches) ? priv : [...priv, scoped]))
              : priv;
            const saveRes = await api('/api/whitelist', 'POST', { allow: { groups: nextGroups, private: nextPriv } });
            if (saveRes?.ok) {
              showConsoleToast(isOn ? `已移出微信白名单 (${rawId})` : `已加入微信白名单 (${rawId})`);
              await loadWechatDiscoveredChats();
              if (typeof refresh === 'function') void refresh();
            }
          } finally {
            btn.disabled = false;
          }
        });
      });

      discList.querySelectorAll('[data-wx-set-owner]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const uid = String(btn.dataset.wxSetOwner || '').trim();
          const name = String(btn.dataset.wxName || '').trim();
          if (!uid) return;
          const ownerEl = document.getElementById('wxDualOwnerId');
          if (ownerEl) ownerEl.value = uid;
          btn.disabled = true;
          try {
            const ok = await saveWechatDualConfig({ silent: true, forceEnable: Boolean(document.getElementById('wxDualEnabled')?.checked) });
            if (ok) {
              showConsoleToast(`已将「${name || uid}」(${uid}) 设为主人微信 ID`);
              await loadWechatDiscoveredChats();
            }
          } finally {
            btn.disabled = false;
          }
        });
      });
    }
  }
}

async function loadWechatDiscoveredChats({ page = wxDiscoveredPage } = {}) {
  const discBox = document.getElementById('wxDualDiscoveredBox');
  if (!discBox) return;
  const query = String(document.getElementById('wxDualDiscoveredSearch')?.value || '').trim();
  const seq = ++wxDiscoveredRequest;
  try {
    const qs = new URLSearchParams({ page: String(page), q: query });
    const r = await api('/api/wechat/discovered-chats?' + qs);
    if (seq !== wxDiscoveredRequest || !r?.ok || !Array.isArray(r.discoveredChats)) return;
    wxDiscoveredPage = r.page;
    renderWechatDiscoveredChats(r, query);
  } catch {}
}

document.getElementById('wxDualDiscoveredSearch')?.addEventListener('input', () => {
  ++wxDiscoveredRequest;
  clearTimeout(wxDiscoveredSearchTimer);
  wxDiscoveredSearchTimer = setTimeout(() => void loadWechatDiscoveredChats({ page: 1 }), 180);
});
document.getElementById('wxDualDiscoveredPrev')?.addEventListener('click', () => {
  void loadWechatDiscoveredChats({ page: wxDiscoveredPage - 1 });
});
document.getElementById('wxDualDiscoveredNext')?.addEventListener('click', () => {
  void loadWechatDiscoveredChats({ page: wxDiscoveredPage + 1 });
});

async function loadWechatDualPanel({ fillForm = false, probeEnv = false, loadContacts = false } = {}) {
  if (loadContacts) void loadWechatDiscoveredChats();
  try {
    const qs = probeEnv ? '?probeEnv=1' : '';
    const r = await api('/api/wechat/status' + qs);
    if (r?.ok) {
      renderWechatDualPanel(r, { fillForm });
      if (probeEnv && r.env) {
        const envBox = document.getElementById('wxDualEnvBox');
        const env = r.env;
        if (envBox) {
          envBox.hidden = false;
          const nodeBadge = `✅ Node ${esc(env.nodeVersion || '22+')}`;
          const engineLabel = env.nativeEngine === 'dotnet-uia'
            ? 'Windows .NET UIA'
            : (env.nativeEngine === 'macos-ax' ? 'macOS 辅助功能' : '不支持的系统');
          const engineBadge = env.nativeReady ? `✅ 原生驱动就绪 (${engineLabel})` : `⚠️ ${engineLabel} 未就绪`;
          const wxBadge = env.wechatRunning
            ? (env.wechatIs4x ? `⚠️ 检测到 ${esc(env.wechatProcess || '微信 4.x')}（不兼容）` : `✅ 已运行 ${esc(env.wechatProcess || '微信 3.9')}`)
            : '⚠️ 未检测到运行中的桌面微信（需 3.9.x）';
          envBox.innerHTML = `<div><b>微信并发通道检测：</b>${nodeBadge} · ${engineBadge} · ${wxBadge} · 独立网关 <code>${esc(r.health?.wsUrl || '')}</code></div>`;
        }
      }
    }
  } catch {}
}

async function saveWechatDualConfig({ silent = false, forceEnable = false } = {}) {
  const msgEl = document.getElementById('wxDualMsg');
  if (msgEl && !silent) { msgEl.textContent = '保存中…'; msgEl.className = 'meta'; }
  const enabledEl = document.getElementById('wxDualEnabled');
  const nextEnabled = forceEnable ? true : Boolean(enabledEl ? enabledEl.checked : true);
  if (enabledEl && forceEnable) enabledEl.checked = true;
  const payload = {
    enabled: nextEnabled,
    autoStart: Boolean(document.getElementById('wxDualAutoStart')?.checked),
    selfName: document.getElementById('wxDualSelfName')?.value?.trim() || '微信哈基米',
    ownerWechatId: document.getElementById('wxDualOwnerId')?.value?.trim() || '',
    watch: document.getElementById('wxDualWatch')?.value?.trim() || '',
  };
  const r = await api('/api/wechat/config', 'POST', { config: payload });
  if (r?.ok) {
    renderWechatDualPanel(r, { fillForm: true });
    if (msgEl && !silent) {
      msgEl.textContent = r.restarted
        ? '✅ 已保存并热重启微信通道使新参数生效'
        : (nextEnabled ? '✅ 微信并发通道配置已保存（不覆盖 QQ 配置）' : '⏹ 已保存并停用微信并发通道');
      msgEl.className = 'meta ok';
    }
    if (!silent) showConsoleToast(r.restarted ? '已保存并热重启微信通道' : '已保存微信并发通道配置');
    return true;
  }
  if (msgEl) {
    msgEl.textContent = '❌ ' + (r?.error || '保存失败');
    msgEl.className = 'meta err';
  }
  return false;
}

async function runWechatDualAction(action, triggerBtn) {
  const msgEl = document.getElementById('wxDualMsg');
  if (triggerBtn) triggerBtn.disabled = true;
  if (msgEl) {
    const labelMap = { start: '正在启动微信并发通道…', stop: '正在停止微信并发通道…', restart: '正在重启微信并发通道…', clear_logs: '清理日志中…' };
    msgEl.textContent = labelMap[action] || '执行中…';
    msgEl.className = 'meta';
  }
  try {
    if (action === 'start' || action === 'restart') {
      await saveWechatDualConfig({ silent: true, forceEnable: true });
    }
    const r = await api('/api/wechat/action', 'POST', { action });
    if (r?.ok) {
      renderWechatDualPanel(r, { fillForm: action === 'start' || action === 'restart' });
      const textMap = {
        start: '✅ 微信并发通道已在后台启动，正在扫描桌面微信会话…',
        stop: '⏹ 已停止微信并发通道进程（如需彻底停用请关闭上方总开关）',
        restart: '🔄 已重启微信并发通道',
        clear_logs: '🧹 已清空微信通道日志',
      };
      if (msgEl) { msgEl.textContent = textMap[action] || '✅ 已完成'; msgEl.className = 'meta ok'; }
      setTimeout(() => void loadWechatDualPanel({ fillForm: false, loadContacts: true }), 1800);
    } else if (msgEl) {
      msgEl.textContent = '❌ ' + (r?.error || '操作失败');
      msgEl.className = 'meta err';
    }
  } finally {
    if (triggerBtn) triggerBtn.disabled = false;
  }
}

document.getElementById('wxDualEnabled')?.addEventListener('change', () => void saveWechatDualConfig());
document.getElementById('wxDualGotoWhitelistBtn')?.addEventListener('click', () => {
  if (typeof window.openSessionsForWechatWhitelist === 'function') {
    window.openSessionsForWechatWhitelist();
  }
});

document.getElementById('wxDualSaveBtn')?.addEventListener('click', () => void saveWechatDualConfig());
document.getElementById('wxDualStartBtn')?.addEventListener('click', function () { void runWechatDualAction('start', this); });
document.getElementById('wxDualRestartBtn')?.addEventListener('click', function () { void runWechatDualAction('restart', this); });
document.getElementById('wxDualStopBtn')?.addEventListener('click', function () { void runWechatDualAction('stop', this); });
document.getElementById('wxDualRefreshBtn')?.addEventListener('click', () => void loadWechatDualPanel({ fillForm: false, loadContacts: true }));
document.getElementById('wxDualClearLogBtn')?.addEventListener('click', function () { void runWechatDualAction('clear_logs', this); });
document.getElementById('wxDualCopyWsBtn')?.addEventListener('click', async () => {
  const urlText = (document.getElementById('wxDualWsUrl')?.textContent || '').trim();
  if (!urlText) return;
  const ok = await copyTextWithFallback(urlText);
  if (ok) {
    showConsoleToast(`✅ 已复制微信反向 WS 接入地址：${urlText}`);
  } else {
    showConsoleToast('⚠️ 自动复制失败，请手动选中上方地址复制');
  }
});
document.getElementById('wxDualCheckEnvBtn')?.addEventListener('click', async function () {
  this.disabled = true;
  const msgEl = document.getElementById('wxDualMsg');
  if (msgEl) { msgEl.textContent = '正在检测本机微信环境…'; msgEl.className = 'meta'; }
  try {
    await loadWechatDualPanel({ fillForm: false, probeEnv: true });
    if (msgEl) { msgEl.textContent = '已完成本机微信并发环境检测'; msgEl.className = 'meta ok'; }
  } finally {
    this.disabled = false;
  }
});

function buildWhaleFallbackUrls() {
  const scheme = ['http:', ''].join('//');
  const portNum = Number(obBridgePort) || 3120;
  const localHost = ['127', '0', '0', '1'].join('.');
  const dockerHost = ['host', 'docker', 'internal'].join('.');
  return {
    localUrl: `${scheme}${localHost}:${portNum}/webhook/wechat`,
    dockerUrl: `${scheme}${dockerHost}:${portNum}/webhook/wechat`,
  };
}

function collectWhaleManagedLauncherFormPayload() {
  return {
    installPath: String(document.getElementById('wxWhaleInstallPath')?.value || '').trim(),
    autoStart: Boolean(document.getElementById('wxWhaleAutoStart')?.checked),
    zeroFocusSend: document.getElementById('wxWhaleZeroFocus')
      ? Boolean(document.getElementById('wxWhaleZeroFocus').checked)
      : true,
  };
}

function renderWhaleWechatPanel(whale, { fillForm = false } = {}) {
  if (!whale || typeof whale !== 'object') return;
  const wCfg = whale.config || {};
  const eps = whale.endpoints || {};
  const lSt = whale.launcher || {};
  const mCfg = wCfg.managedLauncher || lSt.config || {};
  const fb = buildWhaleFallbackUrls();

  const localUrlEl = document.getElementById('wxWhaleLocalUrl');
  if (localUrlEl) localUrlEl.textContent = String(eps.localWebhookUrl || fb.localUrl);
  const dockerUrlEl = document.getElementById('wxWhaleDockerUrl');
  if (dockerUrlEl) {
    const preferredDocker = (wCfg.dedicatedPort >= 1024 && wCfg.dockerBindAll && eps.linuxDockerBridgeUrl)
      ? eps.linuxDockerBridgeUrl
      : (eps.dockerDesktopWebhookUrl || fb.dockerUrl);
    dockerUrlEl.textContent = String(preferredDocker);
  }

  const badgeEl = document.getElementById('wxWhaleStatusBadge');
  if (badgeEl) {
    if (whale.online) {
      const kind = whale.bridgeKind === 'linux-docker' ? 'Docker 桥在线' : 'Windows 4.x 桥在线';
      badgeEl.textContent = whale.account ? `${kind} (${whale.account})` : kind;
      badgeEl.className = 'pill g';
    } else if (lSt.running) {
      badgeEl.textContent = '托管桥运行中 · 等待心跳';
      badgeEl.className = 'pill y';
    } else if (wCfg.enabled) {
      badgeEl.textContent = '已启用 · 等待桥心跳';
      badgeEl.className = 'pill y';
    } else {
      badgeEl.textContent = '未启用';
      badgeEl.className = 'pill';
    }
  }

  const launchBadgeEl = document.getElementById('wxWhaleLauncherBadge');
  if (launchBadgeEl) {
    if (lSt.running) {
      const drvTag = lSt.activeDriverVersion ? ` · wechatauto ${lSt.activeDriverVersion}` : '';
      launchBadgeEl.textContent = `托管运行中 (PID ${lSt.pid || '?'}${drvTag})`;
      launchBadgeEl.className = 'pill g';
    } else if (lSt.lastError) {
      launchBadgeEl.textContent = '启动异常';
      launchBadgeEl.className = 'pill y';
    } else {
      launchBadgeEl.textContent = '未启动';
      launchBadgeEl.className = 'pill';
    }
  }

  const detectedInfoEl = document.getElementById('wxWhaleDetectedInfo');
  if (detectedInfoEl) {
    const det = whale.detected || lSt.detected || null;
    if (lSt.running) {
      const flv = lSt.activeFlavor === 'webrige' ? 'Webrige' : (lSt.activeFlavor === 'whale_girl' ? 'whale_girl' : (lSt.activeFlavor || '外部桥'));
      const drv = lSt.activeDriverVersion ? ` (wechatauto ${lSt.activeDriverVersion})` : '';
      const rootTxt = lSt.activeInstallRoot ? ` · 目录: ${lSt.activeInstallRoot}` : '';
      detectedInfoEl.textContent = `当前托管: ${flv}${drv}${rootTxt}`;
      detectedInfoEl.className = 'meta u-mt-6 ok';
    } else if (lSt.lastError) {
      detectedInfoEl.textContent = `托管启动异常: ${lSt.lastError}`;
      detectedInfoEl.className = 'meta u-mt-6 err';
    } else if (det && det.ok && det.preferred) {
      const p = det.preferred;
      const drv = p.driverVersion ? ` (wechatauto ${p.driverVersion})` : '';
      const extraCnt = Array.isArray(det.candidates) && det.candidates.length > 1 ? `（共识别到 ${det.candidates.length} 个候选目录，已自动优选高版本驱动）` : '';
      detectedInfoEl.textContent = `已识别本机 4.x 桥: ${p.label || p.flavor}${drv} · ${p.installRoot}${extraCnt}`;
      detectedInfoEl.className = 'meta u-mt-6 ok';
    } else if (det && det.ok === false) {
      detectedInfoEl.textContent = '未在默认目录扫描到 Webrige 或 whale_girl；请先安装任一软件，或在下方粘贴其安装目录路径。';
      detectedInfoEl.className = 'meta u-mt-6 err';
    }
  }

  if (Array.isArray(whale.logs)) {
    const logPre = document.getElementById('wxWhaleLauncherLogs');
    if (logPre) {
      if (whale.logs.length > 0) {
        logPre.textContent = whale.logs.map((l) => {
          const t = l.ts ? new Date(l.ts).toLocaleTimeString('zh-CN', { hour12: false }) : '';
          return `[${t}][${l.stream || 'out'}] ${l.text}`;
        }).join('\n');
        logPre.scrollTop = logPre.scrollHeight;
      } else {
        logPre.textContent = '暂无托管微信 4.x 桥日志（点击「一键托管启动 4.x 桥」后在此实时显示脱敏输出）。';
      }
    }
  }

  const tokenHintEl = document.getElementById('wxWhaleTokenHint');
  if (tokenHintEl) {
    if (wxWhalePlainTokenCache) {
      tokenHintEl.textContent = '已就绪：可直接点击右侧按钮复制令牌或一键复制启动命令。';
    } else if (wCfg.hasInboundToken && wCfg.inboundTokenPreview) {
      tokenHintEl.textContent = `当前已保存令牌：${wCfg.inboundTokenPreview}（如需查看完整明文可点「重新生成令牌」或填入自定义令牌保存）。`;
    } else {
      tokenHintEl.textContent = '独立于控制台管理令牌，首次勾选启用或一键托管启动时自动生成 40 位随机令牌。';
    }
  }

  const metaEl = document.getElementById('wxWhaleRuntimeMeta');
  if (metaEl) {
    const parts = [];
    if (whale.online) {
      parts.push(`心跳正常${whale.wechatPid ? ` (PID ${whale.wechatPid})` : ''}`);
    } else if (whale.lastHeartbeatAt > 0) {
      parts.push('心跳已超时离线');
    } else {
      parts.push('尚未收到外部桥心跳');
    }
    parts.push(`已映射 ${Number(whale.mappedGroups) || 0} 群 / ${Number(whale.mappedFriends) || 0} 好友`);
    if (whale.totalInbound > 0) {
      parts.push(`收 ${whale.totalInbound} / 回 ${whale.totalReplied}`);
    }
    const ob = whale.outbox || {};
    const pendingTotal = (Number(ob.pendingStickers) || 0)
      + (Number(ob.pendingAsyncTexts) || 0)
      + (Number(ob.pendingCare) || 0)
      + (Number(ob.pendingBridgeActions) || 0)
      + (Number(ob.pendingPat) || 0);
    if (pendingTotal > 0) {
      parts.push(`待投递动作 ${pendingTotal}`);
    }
    if (whale.dedicatedServer?.listening) {
      parts.push(`隔离端口 ${whale.dedicatedServer.host}:${whale.dedicatedServer.port}`);
    } else if (whale.dedicatedServer?.error) {
      parts.push(`隔离端口异常: ${whale.dedicatedServer.error}`);
    }
    metaEl.textContent = parts.join(' · ');
  }

  if (fillForm || !wxWhaleFormLoaded) {
    const firstLoad = !wxWhaleFormLoaded;
    wxWhaleFormLoaded = true;
    const enEl = document.getElementById('wxWhaleEnabled');
    if (enEl) enEl.checked = wCfg.enabled === true;
    const atEl = document.getElementById('wxWhaleRequireAt');
    if (atEl) atEl.checked = wCfg.groupRequireAt !== false;
    const bwEl = document.getElementById('wxWhaleBypassWl');
    if (bwEl) bwEl.checked = wCfg.bypassWhitelist === true;
    const dpEl = document.getElementById('wxWhaleDedicatedPort');
    if (dpEl) dpEl.value = wCfg.dedicatedPort > 0 ? String(wCfg.dedicatedPort) : '';
    const bindEl = document.getElementById('wxWhaleDockerBindAll');
    if (bindEl) bindEl.checked = wCfg.dockerBindAll === true;
    const instPathEl = document.getElementById('wxWhaleInstallPath');
    if (instPathEl && mCfg.installPath !== undefined) instPathEl.value = String(mCfg.installPath || '');
    const autoEl = document.getElementById('wxWhaleAutoStart');
    if (autoEl) autoEl.checked = mCfg.autoStart === true;
    const zfEl = document.getElementById('wxWhaleZeroFocus');
    if (zfEl) zfEl.checked = mCfg.zeroFocusSend !== false;
  }
}

async function refreshWhaleWechatStatus({ probeInstalls = false, logs = true } = {}) {
  try {
    const qs = `?probeInstalls=${probeInstalls ? '1' : '0'}&logs=${logs ? '1' : '0'}`;
    const r = await api('/api/wechat/whale/status' + qs);
    if (r?.ok) renderWhaleWechatPanel(r, { fillForm: false });
  } catch {}
}

async function runWhaleManagedLauncherAction(action, triggerBtn) {
  const msgEl = document.getElementById('wxWhaleMsg');
  if (triggerBtn) triggerBtn.disabled = true;
  if (msgEl) {
    const progressMap = {
      start: '正在托管启动微信 4.x 桥进程…',
      restart: '正在重启微信 4.x 桥进程…',
      stop: '正在停止托管微信 4.x 桥进程…',
      clear_logs: '正在清空日志…',
    };
    msgEl.textContent = progressMap[action] || '执行中…';
    msgEl.className = 'meta';
  }
  try {
    const managedLauncher = collectWhaleManagedLauncherFormPayload();
    const ownerWechatId = String(document.getElementById('wxDualOwnerId')?.value || '').trim();
    const r = await api('/api/wechat/whale/launcher/action', 'POST', {
      action,
      installPath: managedLauncher.installPath,
      managedLauncher,
      ...(action === 'start' || action === 'restart' ? { ownerWechatId } : {}),
    });
    if (r?.generatedToken) {
      wxWhalePlainTokenCache = String(r.generatedToken);
      const tokInput = document.getElementById('wxWhaleTokenInput');
      if (tokInput) tokInput.value = wxWhalePlainTokenCache;
    }
    if (r?.ok) {
      renderWhaleWechatPanel(r, { fillForm: action === 'start' || action === 'restart' });
      if (action === 'start' || action === 'restart') {
        const logDet = document.getElementById('wxWhaleLauncherLogDetails');
        if (logDet) logDet.open = true;
      }
      const doneMap = {
        start: '已在后台隔离拉起外部微信 4.x 桥进程',
        restart: '已重启外部微信 4.x 桥进程',
        stop: '已停止托管的微信 4.x 桥进程',
        clear_logs: '已清空托管微信 4.x 桥日志',
      };
      const doneTxt = doneMap[action] || '操作已完成';
      if (msgEl) { msgEl.textContent = doneTxt; msgEl.className = 'meta ok'; }
      showConsoleToast(doneTxt);
      setTimeout(() => void refreshWhaleWechatStatus({ probeInstalls: false, logs: true }), 1600);
    } else {
      if (r && typeof r === 'object') renderWhaleWechatPanel(r, { fillForm: false });
      const errTxt = r?.error || '托管启动器操作失败';
      if (msgEl) { msgEl.textContent = errTxt; msgEl.className = 'meta err'; }
      showConsoleToast(errTxt);
    }
  } catch (err) {
    const errTxt = err?.message ?? String(err);
    if (msgEl) { msgEl.textContent = errTxt; msgEl.className = 'meta err'; }
    showConsoleToast(errTxt);
  } finally {
    if (triggerBtn) triggerBtn.disabled = false;
  }
}

async function saveWhaleWechatConfig({ regenerateToken = false } = {}) {
  const msgEl = document.getElementById('wxWhaleMsg');
  if (msgEl) { msgEl.textContent = regenerateToken ? '正在重新生成令牌…' : '保存中…'; msgEl.className = 'meta'; }
  const tokInput = document.getElementById('wxWhaleTokenInput');
  const typedToken = String(tokInput?.value || '').trim();
  const rawPort = String(document.getElementById('wxWhaleDedicatedPort')?.value || '').trim();
  const payload = {
    enabled: regenerateToken ? true : Boolean(document.getElementById('wxWhaleEnabled')?.checked),
    groupRequireAt: Boolean(document.getElementById('wxWhaleRequireAt')?.checked),
    bypassWhitelist: Boolean(document.getElementById('wxWhaleBypassWl')?.checked),
    dedicatedPort: rawPort ? Number(rawPort) : 0,
    dockerBindAll: Boolean(document.getElementById('wxWhaleDockerBindAll')?.checked),
    ownerWechatId: String(document.getElementById('wxDualOwnerId')?.value || '').trim(),
    managedLauncher: collectWhaleManagedLauncherFormPayload(),
    regenerateToken: Boolean(regenerateToken),
  };
  if (!regenerateToken && typedToken) {
    payload.inboundToken = typedToken;
  }
  const r = await api('/api/wechat/whale/config', 'POST', payload);
  if (r?.ok) {
    if (r.generatedToken) {
      wxWhalePlainTokenCache = String(r.generatedToken);
      if (tokInput) tokInput.value = wxWhalePlainTokenCache;
    } else if (typedToken) {
      wxWhalePlainTokenCache = typedToken;
    }
    renderWhaleWechatPanel(r, { fillForm: true });
    if (msgEl) {
      msgEl.textContent = r.generatedToken ? '已保存并生成新桥接令牌' : '微信 4.x 兼容网关配置已保存';
      msgEl.className = 'meta ok';
    }
    showConsoleToast(r.generatedToken ? '已生成并保存微信 4.x 桥接令牌' : '已保存微信 4.x 兼容网关配置');
    void loadWechatDualPanel({ fillForm: false });
    return;
  }
  if (msgEl) {
    msgEl.textContent = r?.error || '保存失败';
    msgEl.className = 'meta err';
  }
}

function currentWhaleTokenForCopy() {
  const typed = String(document.getElementById('wxWhaleTokenInput')?.value || '').trim();
  return typed || wxWhalePlainTokenCache || '';
}

document.getElementById('wxWhaleDetectBtn')?.addEventListener('click', async function () {
  this.disabled = true;
  const infoEl = document.getElementById('wxWhaleDetectedInfo');
  const pathInput = document.getElementById('wxWhaleInstallPath');
  const customPath = String(pathInput?.value || '').trim();
  if (infoEl) {
    infoEl.textContent = '正在扫描本机 Webrige / whale_girl 安装目录与驱动版本…';
    infoEl.className = 'meta u-mt-6';
  }
  try {
    const qs = customPath ? `?path=${encodeURIComponent(customPath)}` : '';
    const r = await api('/api/wechat/whale/launcher/detect' + qs);
    if (r?.ok) {
      renderWhaleWechatPanel(r, { fillForm: false });
      const pref = r.detected?.preferred;
      if (pref && pathInput && !customPath) {
        pathInput.value = String(pref.installRoot || '');
      }
      if (pref) {
        showConsoleToast(`已识别 ${pref.label || pref.flavor}${pref.driverVersion ? ` (wechatauto ${pref.driverVersion})` : ''}`);
      } else {
        showConsoleToast('未扫描到 Webrige 或 whale_girl 安装目录');
      }
    } else if (infoEl) {
      infoEl.textContent = r?.error || '扫描失败';
      infoEl.className = 'meta u-mt-6 err';
    }
  } catch (err) {
    if (infoEl) {
      infoEl.textContent = err?.message ?? String(err);
      infoEl.className = 'meta u-mt-6 err';
    }
  } finally {
    this.disabled = false;
  }
});
document.getElementById('wxWhaleLaunchStartBtn')?.addEventListener('click', function () { void runWhaleManagedLauncherAction('start', this); });
document.getElementById('wxWhaleLaunchRestartBtn')?.addEventListener('click', function () { void runWhaleManagedLauncherAction('restart', this); });
document.getElementById('wxWhaleLaunchStopBtn')?.addEventListener('click', function () { void runWhaleManagedLauncherAction('stop', this); });
document.getElementById('wxWhaleLaunchClearLogBtn')?.addEventListener('click', function () { void runWhaleManagedLauncherAction('clear_logs', this); });
document.getElementById('wxWhaleLaunchRefreshLogBtn')?.addEventListener('click', async function () {
  this.disabled = true;
  try {
    await refreshWhaleWechatStatus({ probeInstalls: true, logs: true });
    showConsoleToast('已刷新微信 4.x 托管桥状态与日志');
  } finally {
    this.disabled = false;
  }
});
document.getElementById('wxWhaleSaveBtn')?.addEventListener('click', () => void saveWhaleWechatConfig({ regenerateToken: false }));
document.getElementById('wxWhaleRegenTokenBtn')?.addEventListener('click', () => void saveWhaleWechatConfig({ regenerateToken: true }));
document.getElementById('wxWhaleToggleTokenBtn')?.addEventListener('click', function () {
  const inp = document.getElementById('wxWhaleTokenInput');
  if (!inp) return;
  const nextType = inp.type === 'password' ? 'text' : 'password';
  inp.type = nextType;
  this.textContent = nextType === 'password' ? '显示' : '隐藏';
});
document.getElementById('wxWhaleCopyTokenBtn')?.addEventListener('click', async () => {
  const tok = currentWhaleTokenForCopy();
  if (!tok) {
    showConsoleToast('当前令牌已脱敏隐藏，可点击「重新生成令牌」获取新明文令牌');
    return;
  }
  const ok = await copyTextWithFallback(tok);
  showConsoleToast(ok ? '已复制 WHALE_BOT_TOKEN 桥接鉴权令牌' : '自动复制失败，请点击「显示」后手动复制');
});
document.getElementById('wxWhaleCopyLocalBtn')?.addEventListener('click', async () => {
  const u = (document.getElementById('wxWhaleLocalUrl')?.textContent || '').trim();
  if (!u) return;
  const ok = await copyTextWithFallback(u);
  showConsoleToast(ok ? `已复制本机 WHALE_BOT_URL：${u}` : '自动复制失败，请手动选中地址复制');
});
document.getElementById('wxWhaleCopyDockerBtn')?.addEventListener('click', async () => {
  const u = (document.getElementById('wxWhaleDockerUrl')?.textContent || '').trim();
  if (!u) return;
  const ok = await copyTextWithFallback(u);
  showConsoleToast(ok ? `已复制 Docker 容器 WHALE_BOT_URL：${u}` : '自动复制失败，请手动选中地址复制');
});
document.getElementById('wxWhaleCopyPsCmdBtn')?.addEventListener('click', async () => {
  const u = (document.getElementById('wxWhaleLocalUrl')?.textContent || '').trim();
  const tok = currentWhaleTokenForCopy() || '<填入你的WHALE_BOT_TOKEN>';
  const cmd = `$env:WHALE_BOT_URL="${u}"; $env:WHALE_BOT_TOKEN="${tok}"; python -m bridge`;
  const ok = await copyTextWithFallback(cmd);
  showConsoleToast(ok ? '已复制 Windows PowerShell 微信 4.x 桥启动命令' : '复制失败，请手动复制地址与令牌');
});
document.getElementById('wxWhaleCopyDockerEnvBtn')?.addEventListener('click', async () => {
  const u = (document.getElementById('wxWhaleDockerUrl')?.textContent || '').trim();
  const tok = currentWhaleTokenForCopy() || '<填入你的WHALE_BOT_TOKEN>';
  const snippet = `-e WHALE_BOT_URL="${u}" -e WHALE_BOT_TOKEN="${tok}"`;
  const ok = await copyTextWithFallback(snippet);
  showConsoleToast(ok ? '已复制 Docker 容器桥环境变量参数' : '复制失败，请手动复制地址与令牌');
});
document.getElementById('wxWhaleSyncContactsBtn')?.addEventListener('click', async function () {
  this.disabled = true;
  const msgEl = document.getElementById('wxWhaleMsg');
  try {
    const r = await api('/api/wechat/whale/refresh-contacts', 'POST', {});
    if (r?.ok) {
      renderWhaleWechatPanel(r, { fillForm: false });
      if (msgEl) {
        msgEl.textContent = '已下发联系人同步指令，将在外部桥下次心跳（约 20 秒内）拉取';
        msgEl.className = 'meta ok';
      }
      showConsoleToast('已排队微信 4.x 联系人同步指令');
      setTimeout(() => void loadWechatDiscoveredChats({ page: 1 }), 21000);
    } else if (msgEl) {
      msgEl.textContent = r?.error || '下发同步指令失败';
      msgEl.className = 'meta err';
    }
  } finally {
    this.disabled = false;
  }
});
