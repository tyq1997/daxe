import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  DAXE_MCP_ROUTING_RULE_END,
  DAXE_MCP_ROUTING_RULE_START,
  buildDaxeAntigravitySkillMd,
  buildDaxeClientRoutingRule,
  buildDaxeClientSkillMd,
} from '@daex/core/mcp-guide';

export const clients = ['dsh', 'workbuddy', 'codex', 'claude', 'antigravity', 'gemini', 'grok'] as const;
export type Client = typeof clients[number];
/** 只写 MCP 优先路由规则的客户端（没有原生记忆钩子实现，不参与钩子安装）。 */
export type RoutingClient = Client | 'trae';
const configFiles: Record<Client, string> = {
  dsh: 'profiles/desktop/cordis.patch.yml', workbuddy: 'settings.json', claude: 'settings.json',
  codex: 'hooks.json', antigravity: 'hooks.json', gemini: 'settings.json', grok: 'hooks/daxe-honcho.json',
};
const routingRuleFiles: Record<RoutingClient, string> = {
  dsh: 'AGENTS.md',
  antigravity: 'GEMINI.md',
  claude: 'CLAUDE.md',
  codex: 'AGENTS.md',
  gemini: 'GEMINI.md',
  workbuddy: 'AGENTS.md',
  grok: 'AGENTS.md',
  trae: 'AGENTS.md',
};
const clientSkillRelativePath = join('skills', 'daxe-mcp', 'SKILL.md');
const start = '# BEGIN Daxe Honcho (managed)';
const end = '# END Daxe Honcho (managed)';
const marker = 'Daxe Honcho (managed)';
function previous(path: string) {
  if (!existsSync(path)) return '';
  if (!lstatSync(path).isFile()) throw Error('非普通配置文件');
  return readFileSync(path, 'utf8');
}

function atomic(path: string, text: string, was = previous(path)) {
  if (was === text) return;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = path + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(temp, text, { flag: 'wx', mode: 0o600 });
    if (previous(path) !== was) throw Error('配置正在修改');
    renameSync(temp, path);
  } finally {
    if (existsSync(temp)) unlinkSync(temp);
  }
}

function configureDsh(original: string, script: string, enabled: boolean) {
  const a = original.indexOf(start);
  const b = original.indexOf(end);
  if ((a < 0) !== (b < 0) || b < a) throw Error('DSH 记忆配置不完整');
  let base = a < 0 ? original : original.slice(0, a) + original.slice(b + end.length).replace(/^\r?\n/, '');
  if (!enabled && a < 0) return original;
  const body = base.split(/\r?\n/).filter(line => line.trim() && !line.trim().startsWith('#')).join('\n').trim();
  if (body === '[]') base = base.replace(/^[ \t]*\[\][ \t]*(?:\r?\n|$)/m, '');
  else if (body && !body.startsWith('- ')) throw Error('DSH 补丁必须是条目列表');
  if (!enabled) return body ? base : base + '[]\n';
  if (/^\s*- id: daxe-honcho-memory\s*$/m.test(base)) throw Error('已有手动管理的 DSH 记忆插件');
  return base + (base && !base.endsWith('\n') ? '\n' : '') + start +
    '\n- insert:\n    - id: daxe-honcho-memory\n      name: ' + JSON.stringify(pathToFileURL(script).href) + '\n' + end + '\n';
}

export function nativeCommand(client: Client, script: string, node = process.execPath) {
  if ([node, script].some(p => /["\r\n%$!`]/.test(p))) throw Error('原生钩子路径不可用');
  return '"' + node.replaceAll('\\', '/') + '" "' + script.replaceAll('\\', '/') + '" ' + client;
}

function configureJson(client: Client, original: string, script: string, enabled: boolean, node: string) {
  const settings = JSON.parse(original.replace(/^\uFEFF/, '') || '{}');
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw Error('原生设置格式无效');
  const command = nativeCommand(client, script, node);
  const before = JSON.stringify(settings);
  if (client === 'antigravity') {
    const key = 'daxe-honcho-memory';
    const existing = settings[key];
    if (existing && !existing.PreInvocation?.some((h: { command?: string }) =>
      h.command?.endsWith('/daxe-honcho.mjs" antigravity'))) throw Error('已有同名 Antigravity 配置');
    const entry = { type: 'command', command, timeout: 8 };
    if (enabled) settings[key] = { ...existing, PreInvocation: [entry], Stop: [entry] };
    else delete settings[key];
  } else {
    const hooks = settings.hooks ?? {};
    if (typeof hooks !== 'object' || Array.isArray(hooks)) throw Error('原生钩子格式无效');
    const events = client === 'gemini' ? ['BeforeAgent', 'AfterAgent']
      : client === 'grok' ? ['UserPromptSubmit', 'PreToolUse', 'Stop']
      : client === 'claude' ? ['UserPromptSubmit', 'Stop'] : ['UserPromptSubmit'];
    for (const event of events) {
      const groups = hooks[event] ?? [];
      if (!Array.isArray(groups)) throw Error('原生钩子格式无效');
      // Codex keys include the group index. Keep the reviewed definition in place when other hooks are added.
      if (client === 'codex' && enabled && !settings.disableAllHooks && !settings.allowManagedHooksOnly &&
          groups.some(group => group?.hooks?.some((hook: { command?: string }) => hook?.command === command))) continue;
      const entries = groups.flatMap(group => {
        if (!Array.isArray(group?.hooks)) return [group];
        const kept = group.hooks.filter((h: { description?: string; command?: string }) =>
          !(client === 'workbuddy' && h?.description === marker) &&
          !(typeof h?.command === 'string' && h.command.endsWith('/daxe-honcho.mjs" ' + client)));
        return kept.length === group.hooks.length ? [group] : kept.length ? [{ ...group, hooks: kept }] : [];
      });
      if (enabled && !settings.disableAllHooks && !settings.allowManagedHooksOnly) {
        entries.push({ hooks: [{ type: 'command', command, timeout: client === 'gemini' ? 8000 : 8,
          ...(client === 'workbuddy' ? { description: marker } : {}),
          ...(client === 'gemini' ? { name: 'daxe-honcho' } : {}),
        }] });
      }
      if (entries.length) hooks[event] = entries;
      else if (groups.length) delete hooks[event];
    }
    if (Object.keys(hooks).length) settings.hooks = hooks;
    else if (settings.hooks && before !== JSON.stringify(settings)) delete settings.hooks;
  }
  return before === JSON.stringify(settings) ? original : JSON.stringify(settings, null, 2) + '\n';
}

function configureMarkdownBlock(original: string, block: string, enabled: boolean) {
  const a = original.indexOf(DAXE_MCP_ROUTING_RULE_START);
  const b = original.indexOf(DAXE_MCP_ROUTING_RULE_END);
  if ((a < 0) !== (b < 0) || b < a) throw Error('Daxe MCP 路由规则标记不完整');
  if (!enabled) {
    if (a < 0) return original;
    const before = original.slice(0, a).replace(/\s+$/, '');
    const after = original.slice(b + DAXE_MCP_ROUTING_RULE_END.length).replace(/^\s+/, '');
    if (!before && !after) return '';
    return before && after ? `${before}\n\n${after}\n` : `${before || after}\n`;
  }
  if (a >= 0) {
    const before = original.slice(0, a);
    const after = original.slice(b + DAXE_MCP_ROUTING_RULE_END.length);
    return `${before}${block}${after}`;
  }
  const trimmed = original.trimEnd();
  return trimmed ? `${trimmed}\n\n${block}\n` : `${block}\n`;
}

export function installClientMcpRouting(client: RoutingClient, root: string, enabled: boolean) {
  const ruleFile = routingRuleFiles[client];
  if (ruleFile) {
    const rulePath = join(root, ruleFile);
    if (enabled || existsSync(rulePath)) {
      const original = previous(rulePath);
      const updated = configureMarkdownBlock(original, buildDaxeClientRoutingRule(), enabled);
      if (!updated && existsSync(rulePath)) unlinkSync(rulePath);
      else if (updated) atomic(rulePath, updated, original);
    }
  }
  if (client === 'antigravity' || client === 'dsh') {
    const skillPath = join(root, clientSkillRelativePath);
    const skillBody = client === 'antigravity' ? buildDaxeAntigravitySkillMd() : buildDaxeClientSkillMd();
    if (enabled) {
      const original = previous(skillPath);
      if (!original || (original.includes(DAXE_MCP_ROUTING_RULE_START) && original.includes(DAXE_MCP_ROUTING_RULE_END))) {
        atomic(skillPath, skillBody, original);
      }
    } else if (existsSync(skillPath)) {
      const original = previous(skillPath);
      if (original.includes(DAXE_MCP_ROUTING_RULE_START) && original.includes(DAXE_MCP_ROUTING_RULE_END)) {
        unlinkSync(skillPath);
      }
    }
  }
}

export function installNativeHook(client: Client, root: string, descriptor: string | null, node = process.execPath) {
  const script = join(root, 'daxe-honcho.mjs');
  const config = join(root, configFiles[client]);
  const endpoint = join(root, 'daxe-honcho.json');
  if (!descriptor && !existsSync(script)) return;
  const original = previous(config);
  const updated = client === 'dsh' ? configureDsh(original, script, !!descriptor)
    : configureJson(client, original, script, !!descriptor, node);
  if (descriptor) {
    atomic(script, readFileSync(new URL('./native-hook.mjs', import.meta.url), 'utf8'));
    atomic(endpoint, descriptor);
  }
  atomic(config, updated, original);
  installClientMcpRouting(client, root, !!descriptor);
  // A running DSH instance can still hold the module until it closes.
  if (!descriptor && existsSync(endpoint)) unlinkSync(endpoint);
}
