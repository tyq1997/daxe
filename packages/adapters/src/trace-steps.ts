import { basename } from 'node:path';
import type { NativeChatTraceStep, NativeChatTurn } from './codex-chat.ts';

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function cleanString(value: unknown): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed.trim();
    } catch { /* keep trimmed */ }
  }
  return trimmed;
}

function firstString(obj: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const val = cleanString(obj[key]);
    if (val) return val;
  }
  return '';
}

function shortBase(filePath: string): string {
  if (!filePath) return '';
  return basename(filePath.replace(/\\/g, '/'));
}

export function normalizeTraceStatus(raw: unknown): 'running' | 'done' | 'error' {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!value) return 'running';
  if (['done', 'completed', 'complete', 'succeeded', 'success', 'ok'].includes(value)) return 'done';
  if (['error', 'failed', 'fail', 'cancelled', 'canceled', 'aborted', 'rejected', 'denied', 'timeout'].includes(value)) {
    return 'error';
  }
  return 'running';
}

export function formatToolTraceStep(input: {
  id?: string;
  toolName?: string;
  title?: string;
  kind?: string;
  args?: unknown;
  detail?: string;
  status?: 'running' | 'done' | 'error';
}): NativeChatTraceStep {
  const rawName = cleanString(input.toolName);
  const rawKind = cleanString(input.kind);
  const title = cleanString(input.title);
  const args = asRecord(input.args);
  const lower = (rawName || rawKind).toLowerCase();

  let canonicalTool = rawName || rawKind || 'tool';
  let label = '';
  let detail = cleanString(input.detail);

  const filePath = firstString(args, [
    'Path', 'path', 'file_path', 'filePath', 'AbsolutePath', 'TargetFile', 'filename', 'file',
  ]);
  const base = shortBase(filePath);

  if (
    /^(?:run_command|bash|shell|exec|execute|command|commandexecution|terminal|run_terminal|run_shell|powershell|cmd)$/.test(lower) ||
    rawKind.toLowerCase() === 'execute'
  ) {
    canonicalTool = 'run_command';
    const summary = firstString(args, ['toolSummary', 'description', 'summary', 'title']) ||
      (title && !/^(?:bash|shell|exec|execute|run_command|terminal)$/i.test(title) ? title : '');
    const rawCmd = args['CommandLine'] ?? args['command'] ?? args['cmd'] ?? args['script'];
    const cmdText = Array.isArray(rawCmd)
      ? rawCmd.map((item) => String(item)).join(' ').trim()
      : cleanString(rawCmd);
    label = summary
      ? `运行命令 · ${summary.slice(0, 64)}`
      : cmdText
        ? `运行命令 · ${cmdText.slice(0, 56)}`
        : '运行命令';
    if (!detail && cmdText) detail = cmdText.slice(0, 320);
  } else if (
    /^(?:read_file|read|view_file|view_file_outline|view_code_item|cat|open_file|get_file)$/.test(lower) ||
    rawKind.toLowerCase() === 'read'
  ) {
    canonicalTool = 'read_file';
    label = base
      ? `读取 ${base}`
      : title && !/^(?:read|read_file)$/i.test(title)
        ? title
        : '读取文件';
    if (!detail && filePath) {
      const s = firstString(args, ['StartLine', 'start_line', 'offset']);
      const e = firstString(args, ['EndLine', 'end_line', 'limit']);
      detail = `${filePath}${s ? ` (L${s}${e ? `-L${e}` : ''})` : ''}`;
    }
  } else if (
    /^(?:edit_file|edit|write_file|write|apply_patch|filechange|replace_file_content|multi_replace_file_content|write_to_file|create_file|str_replace|patch)$/.test(lower) ||
    rawKind.toLowerCase() === 'edit'
  ) {
    const isWrite = /write|create/.test(lower);
    canonicalTool = isWrite ? 'write_file' : 'edit_file';
    const verb = isWrite ? '写入' : '修改';
    label = base
      ? `${verb} ${base}`
      : title && !/^(?:edit|write|edit_file|write_file|apply_patch)$/i.test(title)
        ? title
        : `${verb}文件`;
    if (!detail && filePath) detail = filePath;
  } else if (
    /^(?:grep|grep_search|ripgrep|rg|search_files|search_content|find_by_name|glob|find|list_dir|ls|search)$/.test(lower) ||
    rawKind.toLowerCase() === 'search'
  ) {
    canonicalTool = 'search_files';
    const pattern = firstString(args, ['pattern', 'query', 'Query', 'Pattern', 'regex', 'glob']);
    label = pattern
      ? `搜索文件内容 · ${pattern.slice(0, 56)}`
      : title && !/^(?:grep|glob|search|find)$/i.test(title)
        ? title
        : '搜索文件';
    if (!detail) {
      const searchPath = firstString(args, ['path', 'SearchPath', 'SearchDirectory', 'dir', 'directory']);
      if (searchPath && pattern) detail = `${searchPath} (${pattern})`;
      else if (searchPath) detail = searchPath;
    }
  } else if (/^(?:web_search|search_web|websearch|web_fetch|fetch_url|read_url_content)$/.test(lower)) {
    canonicalTool = 'search_web';
    const query = firstString(args, ['query', 'Query', 'url', 'Url']);
    label = query
      ? `搜索网页 · ${query.slice(0, 56)}`
      : title || '搜索网页';
  } else if (lower === 'call_mcp_tool' || lower === 'mcptoolcall' || lower.startsWith('mcp__')) {
    canonicalTool = 'call_mcp_tool';
    const mcpTool = firstString(args, ['ToolName', 'tool', 'name']) ||
      (lower.startsWith('mcp__') ? rawName.split('__').slice(2).join('__') : '');
    const server = firstString(args, ['ServerName', 'server']);
    label = mcpTool
      ? `调用 MCP · ${server ? `${server}/` : ''}${mcpTool}`
      : title || '调用 MCP 工具';
  } else if (title && !/^[a-f0-9-]{24,}$/i.test(title)) {
    label = title.slice(0, 80);
  } else {
    label = `调用 ${rawName || rawKind || '工具'}`;
  }

  return {
    ...(input.id ? { id: input.id } : {}),
    kind: 'tool',
    label,
    ...(detail ? { detail: detail.slice(0, 400) } : {}),
    toolName: canonicalTool,
    status: input.status ?? 'done',
  };
}

export function mergeTraceStep(
  steps: readonly NativeChatTraceStep[],
  incoming: NativeChatTraceStep,
  options: { append?: boolean; maxSteps?: number; maxDetailLength?: number } = {},
): NativeChatTraceStep[] {
  const maxSteps = options.maxSteps ?? 80;
  const maxDetailLength = options.maxDetailLength ?? 2400;
  const next = steps.map((step) => ({ ...step }));

  if (incoming.kind === 'tool') {
    for (const step of next) {
      if (step.kind === 'thinking' && step.status === 'running') {
        step.status = 'done';
      }
    }
  }

  const index = incoming.id ? next.findIndex((step) => step.id === incoming.id) : -1;
  if (index >= 0) {
    const current = next[index]!;
    const mergedDetail = options.append
      ? `${current.detail ?? ''}${incoming.detail ?? ''}`.slice(0, maxDetailLength)
      : incoming.detail !== undefined
        ? incoming.detail.slice(0, maxDetailLength)
        : current.detail;
    next[index] = {
      ...current,
      kind: incoming.kind,
      label: incoming.label || current.label,
      ...(mergedDetail ? { detail: mergedDetail } : {}),
      ...(incoming.toolName || current.toolName ? { toolName: incoming.toolName || current.toolName } : {}),
      status: incoming.status ?? current.status,
    };
  } else {
    next.push({
      ...incoming,
      ...(incoming.detail ? { detail: incoming.detail.slice(0, maxDetailLength) } : {}),
    });
    if (next.length > maxSteps) next.splice(0, next.length - maxSteps);
  }
  return next;
}

export interface AcpSessionUpdatePayload {
  sessionUpdate?: string;
  toolCallId?: string;
  title?: string;
  kind?: string;
  status?: string;
  rawInput?: unknown;
  input?: unknown;
  locations?: Array<{ path?: string; line?: number }>;
  _meta?: Record<string, unknown>;
  content?: { type?: string; text?: string } | Array<{ type?: string; text?: string; content?: { type?: string; text?: string } }>;
}

export function createAcpTraceEmitter(onTrace?: NativeChatTurn['onTrace']) {
  let thoughtIndex = 0;
  let activeThoughtId: string | null = null;
  const tools = new Map<string, { title?: string; kind?: string; toolName?: string; args?: unknown }>();

  const closeThought = () => {
    if (!activeThoughtId) return;
    onTrace?.({ id: activeThoughtId, kind: 'thinking', label: '思考', status: 'done' });
    activeThoughtId = null;
    thoughtIndex += 1;
  };

  return {
    observe(update: AcpSessionUpdatePayload | undefined) {
      if (!update || !onTrace) return;
      const kind = update.sessionUpdate;
      if (kind === 'agent_thought_chunk') {
        const text = !Array.isArray(update.content) && update.content?.type === 'text' && typeof update.content.text === 'string'
          ? update.content.text
          : '';
        if (!text) return;
        activeThoughtId ??= `thought-${thoughtIndex}`;
        onTrace(
          { id: activeThoughtId, kind: 'thinking', label: '思考', detail: text, status: 'running' },
          { append: true },
        );
        return;
      }
      if (kind === 'agent_message_chunk') {
        closeThought();
        return;
      }
      if (kind === 'tool_call' || kind === 'tool_call_update') {
        closeThought();
        const id = cleanString(update.toolCallId) || `tool-${tools.size + 1}`;
        const prev = tools.get(id) ?? {};
        const metaTool = cleanString(update._meta?.['codebuddy.ai/toolName'] ?? update._meta?.['toolName']);
        const locPath = Array.isArray(update.locations) ? cleanString(update.locations[0]?.path) : '';
        const mergedArgs = update.rawInput ?? update.input ?? prev.args ?? (locPath ? { path: locPath } : undefined);
        const nextMeta = {
          title: cleanString(update.title) || prev.title,
          kind: cleanString(update.kind) || prev.kind,
          toolName: metaTool || prev.toolName,
          args: mergedArgs,
        };
        tools.set(id, nextMeta);
        const status = update.status
          ? normalizeTraceStatus(update.status)
          : kind === 'tool_call'
            ? 'running'
            : 'running';
        onTrace(formatToolTraceStep({
          id,
          toolName: nextMeta.toolName,
          title: nextMeta.title,
          kind: nextMeta.kind,
          args: nextMeta.args,
          status,
        }));
      }
    },
    finish() {
      closeThought();
    },
  };
}
