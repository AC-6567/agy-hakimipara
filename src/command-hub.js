/**
 * 全局统一 QQ 命令目录、0-Token `/help` 帮助总览与重名消歧路由 (src/command-hub.js)
 *
 * 解决 Issue #255：
 * - 统一聚合：控制台管理命令 + 宿主内置玩法（跑团 / 桌游 / 求真 / 成语 / 视频提取）+ 所有已启用扩展插件；
 * - 内置 0-Token `/help`（别名 `/帮助`、`/菜单`）：按会话类型（群聊/私聊）与权限（主人/管理员/普通用户）过滤，支持分页与按模块/命令查详细用法；
 * - 统一 `/` 推荐前缀：将 `/跑团 ...`、`/桌游`、`/海龟汤` 等无缝桥接到原有内置模块，保留 `.` 与纯文字兼容别名；
 * - 重名消歧：支持 `/插件名 命令 [参数]` 或 `/<插件ID> <命令> [参数]` 定向路由到指定插件。
 */

import { buildBuiltinMenuCatalogEntries } from './extensions/menu-metadata.js';

const GLOBAL_HELP_RE = /^\/(?:help|帮助|菜单)(?:\s+([\s\S]*))?$/i;
const PAGE_SIZE = 12;

export const CONSOLE_ADMIN_COMMANDS = Object.freeze([
  { cmd: '/reset', aliases: ['/new'], usage: '/reset（或 /new）', desc: '重置当前会话上下文并开新对话', scope: 'all', ownerOnly: true },
  { cmd: '/status', aliases: [], usage: '/status', desc: '查看当前桥接在线状态、模型与会话信息', scope: 'all', ownerOnly: true },
  { cmd: '/model', aliases: [], usage: '/model [模型名]', desc: '查看或切换当前会话使用的 AI 模型', scope: 'all', ownerOnly: true },
  { cmd: '/role', aliases: [], usage: '/role [角色名]', desc: '查看或切换当前角色卡', scope: 'all', ownerOnly: true },
  { cmd: '/silent', aliases: ['/active'], usage: '/silent | /active', desc: '切换全局静默模式（仅管理员可对话）或恢复正常接话', scope: 'all', ownerOnly: true },
  { cmd: '/pause', aliases: ['/resume'], usage: '/pause | /resume', desc: '暂停或恢复 AI 自动唤醒回复', scope: 'all', ownerOnly: true },
  { cmd: '/成长', aliases: [], usage: '/成长 [状态|暂停|恢复|撤销|清空]', desc: '查看或管理角色长期相处成长记录', scope: 'all', ownerOnly: true },
]);

const TABLETOP_SLASH_MAP = Object.freeze({
  '/桌游': '.桌游',
  '/海龟汤': '.海龟汤',
  '/谁是卧底': '.谁是卧底',
  '/数字炸弹': '.数字炸弹',
  '/加入': '.加入',
  '/开始': '.开始',
  '/结束': '.结束',
});

function normToken(raw) {
  return String(raw || '').trim().toLowerCase();
}

function stripLeadingPrefix(raw) {
  return String(raw || '').trim().replace(/^[/.。]+/, '').trim();
}

function scopeMatches(scope, kind) {
  const s = String(scope || 'all').toLowerCase();
  if (s === 'all' || !kind) return true;
  return s === kind;
}

function formatScopeTag(scope) {
  const s = String(scope || 'all').toLowerCase();
  if (s === 'group') return '仅群聊';
  if (s === 'private') return '仅私聊';
  return '群聊/私聊';
}

function formatOwnerTag(ownerOnly) {
  return ownerOnly ? '仅管理员' : '所有人';
}

function toRecommendedSlash(cmd) {
  const raw = String(cmd || '').trim();
  if (!raw) return '';
  if (raw.startsWith('/')) return raw;
  if (raw.startsWith('.')) {
    const bare = raw.slice(1);
    if (TABLETOP_SLASH_MAP[`/${bare}`]) return `/${bare}`;
    if (bare === '提取视频') return '/提取视频';
    return `/跑团 ${bare}`;
  }
  return `/${raw}`;
}

/**
 * 构建当前会话可见的统一命令目录（按分类分组）。
 */
export function buildGlobalCommandCatalog({ cfg = null, extensionManager = null, kind = 'group', isOwner = false } = {}) {
  const modules = [];

  // 1. 控制台管理命令（仅主人/管理员可见）
  const adminCmds = CONSOLE_ADMIN_COMMANDS
    .filter((c) => (!c.ownerOnly || isOwner) && scopeMatches(c.scope, kind))
    .map((c) => ({
      cmd: c.cmd,
      recommended: c.cmd,
      aliases: [...(c.aliases || [])],
      usage: c.usage,
      desc: c.desc,
      scope: c.scope,
      ownerOnly: Boolean(c.ownerOnly),
      sourceId: 'console-admin',
      sourceName: '控制台管理',
      group: '系统管理',
    }));
  if (adminCmds.length > 0) {
    modules.push({
      id: 'console-admin',
      name: '控制台管理',
      group: '系统管理',
      description: '会话管理、模型切换与运行状态控制',
      aliases: ['管理', '控制台', '系统', 'admin'],
      builtin: true,
      commands: adminCmds,
    });
  }

  // 2. 扩展插件 + 宿主内置模块（复用 menu-metadata.js 单一数据源）
  const rawCatalog = typeof extensionManager?.getMenuCatalog === 'function'
    ? extensionManager.getMenuCatalog()
    : buildBuiltinMenuCatalogEntries(cfg);

  // 确保即使 extensionManager 存在但未包含 builtin 时也能补齐
  const catalogList = Array.isArray(rawCatalog) ? [...rawCatalog] : [];
  if (typeof extensionManager?.getMenuCatalog === 'function') {
    const existingIds = new Set(catalogList.map((e) => e?.id).filter(Boolean));
    for (const b of buildBuiltinMenuCatalogEntries(cfg)) {
      if (!existingIds.has(b.id)) catalogList.push(b);
    }
  }

  for (const entry of catalogList) {
    if (!entry || !entry.id) continue;
    const rawMenuCmds = Array.isArray(entry.menuCommands) && entry.menuCommands.length > 0
      ? entry.menuCommands
      : (Array.isArray(entry.commands) ? entry.commands.map((c) => ({ cmd: c, desc: entry.description || '', scope: 'all' })) : []);
    const visibleCmds = [];
    for (const c of rawMenuCmds) {
      const cmdStr = String(c?.cmd || '').trim();
      if (!cmdStr) continue;
      if (c.ownerOnly === true && !isOwner) continue;
      if (!scopeMatches(c.scope, kind)) continue;
      const rec = entry.id === 'builtin-trpg'
        ? (cmdStr === '.help' ? '/跑团 帮助' : toRecommendedSlash(cmdStr))
        : (entry.id === 'builtin-fact-check' ? '/求真' : toRecommendedSlash(cmdStr));
      const aliases = [];
      if (rec && rec !== cmdStr) aliases.push(cmdStr);
      visibleCmds.push({
        cmd: cmdStr,
        recommended: rec || cmdStr,
        aliases,
        usage: String(c.usage || rec || cmdStr).trim(),
        desc: String(c.desc || entry.description || '').trim(),
        scope: c.scope || 'all',
        ownerOnly: c.ownerOnly === true,
        sourceId: entry.id,
        sourceName: entry.name || entry.id,
        group: entry.menuGroup || (entry.builtin ? '内置功能' : (entry.moduleLabel || '扩展插件')),
      });
    }
    if (visibleCmds.length === 0) continue;
    modules.push({
      id: entry.id,
      name: entry.name || entry.id,
      group: entry.menuGroup || (entry.builtin ? '内置功能' : (entry.moduleLabel || '扩展插件')),
      description: String(entry.description || '').trim(),
      aliases: Array.isArray(entry.menuAliases) ? [...entry.menuAliases] : [],
      builtin: Boolean(entry.builtin),
      commands: visibleCmds,
    });
  }

  // 检测重名命令以便在帮助中提示 /插件名 命令 消歧
  const cmdOwners = new Map();
  for (const mod of modules) {
    for (const c of mod.commands) {
      const key = stripLeadingPrefix(c.cmd).toLowerCase();
      if (!key) continue;
      if (!cmdOwners.has(key)) cmdOwners.set(key, new Set());
      cmdOwners.get(key).add(mod.name);
    }
  }
  const duplicateKeys = new Set([...cmdOwners.entries()].filter(([, set]) => set.size > 1).map(([k]) => k));
  for (const mod of modules) {
    for (const c of mod.commands) {
      const key = stripLeadingPrefix(c.cmd).toLowerCase();
      c.hasConflict = duplicateKeys.has(key);
    }
  }

  return { modules, duplicateKeys: [...duplicateKeys] };
}

/**
 * 解析并响应 0-Token 全局 `/help`（支持 `/帮助`、`/菜单`、分页与按模块/命令查详情）。
 */
export function handleGlobalHelpCommand(plainContent, { cfg = null, extensionManager = null, kind = 'group', isOwner = false } = {}) {
  const m = GLOBAL_HELP_RE.exec(String(plainContent || '').trim());
  if (!m) return { handled: false };

  const query = String(m[1] || '').trim();
  const { modules } = buildGlobalCommandCatalog({ cfg, extensionManager, kind, isOwner });

  // 1) 纯数字或空参数 -> 分页展示全部命令总览
  if (!query || /^\d+$/.test(query)) {
    const flat = [];
    for (const mod of modules) {
      for (const c of mod.commands) {
        flat.push({ mod, cmd: c });
      }
    }
    if (flat.length === 0) {
      return {
        handled: true,
        reply: '📖 当前会话暂无可用命令（可在控制台启用内置玩法或安装扩展插件）。',
      };
    }
    const totalPages = Math.max(1, Math.ceil(flat.length / PAGE_SIZE));
    const page = Math.min(totalPages, Math.max(1, Number(query || 1) || 1));
    const slice = flat.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);

    const byGroup = new Map();
    for (const item of slice) {
      const g = item.mod.group || '常用功能';
      if (!byGroup.has(g)) byGroup.set(g, []);
      byGroup.get(g).push(item);
    }

    const lines = [`📖 命令总览（第 ${page}/${totalPages} 页 · 共 ${flat.length} 条可用命令）`];
    for (const [groupName, items] of byGroup) {
      lines.push(`\n【${groupName}】`);
      for (const { mod, cmd } of items) {
        const aliasHint = cmd.aliases.length ? `（兼容：${cmd.aliases.join(' / ')}）` : '';
        const conflictHint = cmd.hasConflict ? ` [重名可用 /${mod.id} ${stripLeadingPrefix(cmd.cmd)}]` : '';
        const permHint = cmd.ownerOnly ? ' [管理]' : '';
        lines.push(`• ${cmd.recommended}${aliasHint}${permHint} — ${cmd.desc || mod.name}${conflictHint}`);
      }
    }
    const footer = [];
    if (totalPages > 1) footer.push(`翻页：/help ${page < totalPages ? page + 1 : 1}`);
    footer.push('查用法：/help <模块名或命令名>');
    if (cfg?.socialV2?.trpg?.enabled === true) footer.push('跑团专查：.help');
    lines.push(`\n💡 ${footer.join(' · ')}`);
    return { handled: true, reply: lines.join('\n') };
  }

  // 2) 按模块名 / 插件 ID / 别名查询该模块全部命令
  const qLower = query.toLowerCase();
  const qBare = stripLeadingPrefix(query).toLowerCase();
  const matchedMod = modules.find((mod) => (
    mod.id.toLowerCase() === qLower
    || mod.name.toLowerCase() === qLower
    || mod.name.toLowerCase().includes(qLower)
    || mod.aliases.some((a) => a.toLowerCase() === qLower || a.toLowerCase() === qBare)
  ));
  if (matchedMod) {
    const lines = [
      `📦 ${matchedMod.name}（${matchedMod.builtin ? '宿主内置' : `插件 ${matchedMod.id}`}）`,
      matchedMod.description ? `简介：${matchedMod.description}` : '',
      '可用命令：',
    ].filter(Boolean);
    for (const c of matchedMod.commands) {
      const aliasText = c.aliases.length ? ` | 兼容别名：${c.aliases.join(' / ')}` : '';
      lines.push(`• ${c.usage} — ${c.desc || '无描述'}（${formatScopeTag(c.scope)} · ${formatOwnerTag(c.ownerOnly)}${aliasText}）`);
    }
    return { handled: true, reply: lines.join('\n') };
  }

  // 3) 按具体命令名查询详细用法（支持带/不带前缀匹配）
  const matchedCmds = [];
  for (const mod of modules) {
    for (const c of mod.commands) {
      const candidates = [c.cmd, c.recommended, ...(c.aliases || [])].map((x) => stripLeadingPrefix(x).toLowerCase());
      if (candidates.includes(qBare) || normToken(c.cmd) === qLower || normToken(c.recommended) === qLower) {
        matchedCmds.push({ mod, cmd: c });
      }
    }
  }
  if (matchedCmds.length > 0) {
    const lines = matchedCmds.map(({ mod, cmd }) => {
      const parts = [
        `🔎 ${cmd.recommended}（来源：${mod.name}${mod.builtin ? '' : ` / ${mod.id}`}）`,
        `• 用法：${cmd.usage}`,
        cmd.desc ? `• 说明：${cmd.desc}` : '',
        cmd.aliases.length ? `• 兼容别名：${cmd.aliases.join('、')}` : '',
        `• 适用场景：${formatScopeTag(cmd.scope)} | 权限：${formatOwnerTag(cmd.ownerOnly)}`,
        cmd.hasConflict ? `• 重名消歧：/${mod.id} ${stripLeadingPrefix(cmd.cmd)}` : '',
      ].filter(Boolean);
      return parts.join('\n');
    });
    return { handled: true, reply: lines.join('\n\n') };
  }

  return {
    handled: true,
    reply: `未找到与「${query}」匹配的命令或模块。发送 /help 查看当前会话全部可用命令总览。`,
  };
}

/**
 * 将统一 `/` 推荐前缀的宿主内置命令转写为原有内置引擎可识别的格式（保留原参数）。
 * 返回 null 表示非内置转写命令。
 */
export function rewriteUnifiedSlashForBuiltin(plainContent, cfg = null) {
  const raw = String(plainContent || '').trim();
  if (!raw.startsWith('/')) return null;
  const v2 = cfg?.socialV2 || {};

  // 1) /跑团 <子命令> -> .<子命令>（例如 /跑团 帮助 -> .help，/跑团 r 1d100 -> .r 1d100）
  if (v2.trpg?.enabled === true) {
    const trpgM = /^\/(?:跑团|trpg)(?:\s+([\s\S]*))?$/i.exec(raw);
    if (trpgM) {
      const sub = String(trpgM[1] || '').trim();
      if (!sub || /^(?:帮助|help)$/i.test(sub)) return '.help';
      if (sub.startsWith('.') || sub.startsWith('。')) return sub;
      return `.${sub}`;
    }
  }

  // 2) /桌游、/海龟汤、/谁是卧底、/数字炸弹、/加入、/开始、/结束 -> 对应 .命令
  if (v2.tabletop?.enabled === true) {
    const sp = raw.search(/\s/);
    const head = sp === -1 ? raw : raw.slice(0, sp);
    const tail = sp === -1 ? '' : raw.slice(sp);
    const mapped = TABLETOP_SLASH_MAP[head];
    if (mapped) return `${mapped}${tail}`;
  }

  return null;
}

/**
 * 解析 `/插件名 命令 [参数]` 或 `/<插件ID> <命令> [参数]` 重名消歧调用。
 * 命中时返回 { extensionId, innerCommand }，否则返回 null。
 */
export function resolveScopedExtensionCommand(plainContent, extensionManager) {
  const raw = String(plainContent || '').trim();
  if (!raw.startsWith('/') || typeof extensionManager?.list !== 'function') return null;
  const m = /^\/([^\s]+)\s+([^\s]+)([\s\S]*)$/.exec(raw);
  if (!m) return null;
  const targetToken = String(m[1] || '').trim().toLowerCase();
  const cmdPart = String(m[2] || '').trim();
  const restPart = String(m[3] || '');
  if (!targetToken || !cmdPart) return null;

  const list = extensionManager.list();
  const hit = list.find((item) => {
    if (!item || !item.enabled || item.loadFailed) return false;
    const idMatch = String(item.id || '').toLowerCase() === targetToken;
    const nameMatch = String(item.name || '').toLowerCase() === targetToken
      || String(item.capsuleLabel || '').toLowerCase() === targetToken;
    const aliasMatch = Array.isArray(item.menuAliases) && item.menuAliases.some((a) => String(a || '').toLowerCase() === targetToken);
    return idMatch || nameMatch || aliasMatch;
  });
  if (!hit) return null;

  const normalizedCmd = cmdPart.startsWith('/') ? cmdPart : `/${cmdPart}`;
  const cmds = Array.isArray(hit.commands) ? hit.commands : [];
  if (!cmds.includes(normalizedCmd)) return null;
  return {
    extensionId: hit.id,
    innerCommand: `${normalizedCmd}${restPart}`,
  };
}

/**
 * 为仅通过 onMessage 处理纯文字触发的旧插件补齐：
 * 1) 定向重名消歧：`/插件名 决斗 @某人` 或 `/<插件ID> 决斗 @某人` -> 仅调度该插件 onMessage("决斗 @某人")；
 * 2) 统一 `/` 推荐别名：`/决斗 @某人` -> 若唯一匹配某插件在 menuCommands 声明的纯文字触发词则定向调度，若多个插件重名则返回消歧提示。
 */
export function resolveOnMessagePluginSlash(plainContent, extensionManager) {
  const raw = String(plainContent || '').trim();
  if (!raw.startsWith('/') || typeof extensionManager?.list !== 'function') return null;
  const list = extensionManager.list().filter((item) => item && item.enabled && !item.loadFailed);
  if (!list.length) return null;

  const menuCatalog = typeof extensionManager.getMenuCatalog === 'function' ? extensionManager.getMenuCatalog() : [];
  const menuById = new Map(menuCatalog.filter((e) => e && e.id).map((e) => [e.id, e]));

  const getPlainMenuTriggers = (item) => {
    const entry = menuById.get(item.id) || item;
    const mcs = Array.isArray(entry?.menuCommands) ? entry.menuCommands : [];
    const registeredSlash = new Set(Array.isArray(item.commands) ? item.commands : []);
    const out = [];
    for (const mc of mcs) {
      const cmd = String(mc?.cmd || '').trim();
      if (!cmd || cmd.startsWith('/') || registeredSlash.has(`/${cmd}`)) continue;
      out.push(cmd);
    }
    return out;
  };

  // 1) 定向消歧：/插件名|插件ID <纯文字命令> [参数]
  const scopedM = /^\/([^\s]+)\s+([^\s]+)([\s\S]*)$/.exec(raw);
  if (scopedM) {
    const targetToken = String(scopedM[1] || '').trim().toLowerCase();
    const cmdPart = stripLeadingPrefix(scopedM[2]);
    const restPart = String(scopedM[3] || '');
    const hit = list.find((item) => {
      const entry = menuById.get(item.id) || item;
      const aliases = Array.isArray(entry?.menuAliases) ? entry.menuAliases : (Array.isArray(item.menuAliases) ? item.menuAliases : []);
      return String(item.id || '').toLowerCase() === targetToken
        || String(item.name || '').toLowerCase() === targetToken
        || String(item.capsuleLabel || '').toLowerCase() === targetToken
        || aliases.some((a) => String(a || '').toLowerCase() === targetToken);
    });
    if (hit && cmdPart) {
      const triggers = getPlainMenuTriggers(hit);
      const matchedTrig = triggers.find((t) => t.toLowerCase() === cmdPart.toLowerCase());
      if (matchedTrig) {
        return { mode: 'scoped', extensionId: hit.id, rewrittenText: `${matchedTrig}${restPart}` };
      }
    }
  }

  // 2) 统一 `/` 前缀：/<纯文字命令> [参数]
  const headM = /^\/([^\s]+)([\s\S]*)$/.exec(raw);
  if (!headM) return null;
  const cmdBare = String(headM[1] || '').trim();
  const rest = String(headM[2] || '');
  if (!cmdBare) return null;

  const matches = [];
  for (const item of list) {
    const triggers = getPlainMenuTriggers(item);
    const matchedTrig = triggers.find((t) => t.toLowerCase() === cmdBare.toLowerCase());
    if (matchedTrig) matches.push({ item, trigger: matchedTrig });
  }
  if (matches.length === 1) {
    return { mode: 'unified', extensionId: matches[0].item.id, rewrittenText: `${matches[0].trigger}${rest}` };
  }
  if (matches.length > 1) {
    const hints = matches.map((x) => `/${x.item.id} ${x.trigger}`).join('、');
    return {
      mode: 'ambiguous',
      reply: `多个插件均支持「${cmdBare}」命令，请指定插件名消歧：${hints}`,
    };
  }
  return null;
}
