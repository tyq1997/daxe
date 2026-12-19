import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { readDshCompressedHistory } from '@daex/adapters';
import Database from 'better-sqlite3';

export const localMemoryKinds = ['session', 'skill', 'plugin', 'note'] as const;
export type LocalMemoryKind = (typeof localMemoryKinds)[number];
export interface LocalSource {
  key: string;
  platform: string;
  kind: LocalMemoryKind;
  title: string;
  read(): Promise<string>;
}
type Row = Record<string, unknown>;
const object = (v: unknown): Row =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Row) : {};
export const fingerprint = (s: string) => createHash('sha256').update(s).digest('hex');
const ignored = new Set([
  'node_modules',
  '.git',
  '.cache',
  'backups',
  'marketplaces',
  '__pycache__',
  'dist',
  'target',
  'tool-results',
  '.openclaw-install-backups',
]);

async function* files(
  root: string,
  onFailure?: (file: string, error: unknown) => void,
): AsyncGenerator<string> {
  try {
    if (!(await lstat(root)).isDirectory() || relative(resolve(root), await realpath(root)) !== '')
      return;
    for (const entry of await readdir(root, { withFileTypes: true })) {
      const file = join(root, entry.name);
      if (entry.isFile()) yield file;
      else if (entry.isDirectory() && !ignored.has(entry.name)) yield* files(file, onFailure);
    }
  } catch (cause) {
    if (!['ENOENT', 'ENOTDIR'].includes((cause as NodeJS.ErrnoException).code ?? '')) {
      if (onFailure) onFailure(root, cause);
      else throw cause;
    }
  }
}
function parts(value: unknown): string {
  if (typeof value === 'string') return value;
  return Array.isArray(value)
    ? value
        .flatMap((piece) => {
          const part = object(piece);
          return ['text', 'input_text', 'output_text'].includes(String(part.type)) &&
            typeof part.text === 'string'
            ? [part.text]
            : [];
        })
        .join('\n')
    : '';
}
function turn(event: Row, format: string): string {
  let role: unknown, content: unknown;
  if (format === 'Codex') {
    const payload = object(event.payload);
    if (event.type !== 'response_item' || payload.type !== 'message') return '';
    ({ role, content } = payload);
  } else if (format === 'DSH') {
    const data = object(event.data);
    if (event.type === 'assistant/message') {
      role = 'assistant';
      content = object(data.message).content;
    }
    if (event.type === 'user/message') {
      role = 'user';
      content = data.content;
    }
  } else {
    const message = event.message ? object(event.message) : event;
    role = message.role ?? event.type;
    content = message.content;
    if (format === 'Gemini' && role === 'gemini') role = 'assistant';
  }
  const text = parts(content).trim();
  if (!text || (role !== 'assistant' && role !== 'user')) return '';
  return (role === 'user' ? '用户\n' : '助手\n') + text;
}
async function* historyRows(path: string): AsyncGenerator<Row> {
  if (path.endsWith('.zstd')) {
    yield* readDshCompressedHistory(path);
    return;
  }
  const file = createReadStream(path);
  const lines = createInterface({ input: file, crlfDelay: Infinity });
  let valid = 0,
    invalid = 0;
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      let data: unknown;
      try {
        data = JSON.parse(line);
        valid++;
      } catch {
        invalid++;
        continue;
      }
      yield object(data);
    }
  } finally {
    lines.close();
    file.destroy();
  }
  if (invalid && !valid) throw new Error('无法解析会话记录');
}

async function transcript(path: string, format: string): Promise<string> {
  const messages: string[] = [];
  for await (const event of historyRows(path)) {
    const text = turn(event, format);
    if (text) messages.push(text);
  }
  return messages.join('\n\n');
}

async function dshTranscript(paths: string[]): Promise<string> {
  if (paths.length === 1) return transcript(paths[0]!, 'DSH');
  // Upgrades can leave divergent copies of one session. DSH keeps message IDs across formats.
  const messages = new Map<string, { text: string; time: number }>();
  for (const file of paths.sort()) {
    const occurrences = new Map<string, number>();
    for await (const event of historyRows(file)) {
      const text = turn(event, 'DSH');
      if (!text) continue;
      const data = object(event.data);
      const id = data.id ?? object(data.message).id;
      const time =
        typeof event.time === 'number' ? event.time : Date.parse(String(event.time ?? ''));
      let key = event.type + ':' + String(id);
      if (!id) {
        const signature = fingerprint(String(time) + '\n' + text);
        const count = (occurrences.get(signature) ?? 0) + 1;
        occurrences.set(signature, count);
        key = signature + ':' + count;
      }
      messages.set(key, { text, time });
    }
  }
  const ordered = [...messages.values()];
  if (ordered.every((m) => Number.isFinite(m.time))) ordered.sort((a, b) => a.time - b.time);
  return ordered.map((m) => m.text).join('\n\n');
}

function skillName(file: string) {
  return basename(file).toLowerCase() === 'skill.md';
}
function source(
  platform: string,
  kind: LocalMemoryKind,
  identity: string,
  title: string,
  read: LocalSource['read'],
): LocalSource {
  return { key: fingerprint([platform, kind, identity].join('\0')), platform, kind, title, read };
}

export async function discoverLocalMemory(
  home = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<LocalSource[]> {
  home = await realpath(home);
  const items: LocalSource[] = [];
  const failed = (platform: string, kind: LocalMemoryKind) => (file: string, error: unknown) => {
    items.push(
      source(platform, kind, file, basename(file), async () => {
        throw error;
      }),
    );
  };
  async function directory(
    platform: string,
    root: string,
    sub: string,
    mode: 'sessions' | 'catalog' | 'notes',
  ) {
    const kind = mode === 'sessions' ? 'session' : mode === 'notes' ? 'note' : 'skill';
    const dshSessions = new Map<string, string[]>();
    for await (const file of files(join(root, sub), failed(platform, kind))) {
      const name = basename(file);
      const identity = relative(root, file).split(sep).join('/');
      const readText = () => readFile(file, 'utf8');
      if (mode === 'sessions') {
        if (/\/memory\/.*\.(?:md|txt)$/i.test(identity)) {
          items.push(source(platform, 'note', identity, name, readText));
          continue;
        }
        if (platform === 'DSH') {
          if (/^session(?:\.v4)?\.jsonl(?:\.zstd)?$/.test(name)) {
            const id = basename(dirname(file));
            const copies = dshSessions.get(id) ?? [];
            copies.push(file);
            dshSessions.set(id, copies);
          }
          continue;
        }
        const sessionFile =
          platform === 'Gemini'
            ? /^session-.*\.json$/.test(name)
            : platform === 'Codex'
              ? /^rollout-.*\.jsonl$/.test(name)
              : /\.jsonl$/.test(name);
        if (!sessionFile) continue;
        const id = name.replace(/\.jsonl?$/, '');
        items.push(
          source(platform, 'session', id, id, async () => {
            if (platform !== 'Gemini') return transcript(file, platform);
            const data = object(JSON.parse(await readText()));
            return Array.isArray(data.messages)
              ? data.messages
                  .map((m) => turn(object(m), platform))
                  .filter(Boolean)
                  .join('\n\n')
              : '';
          }),
        );
      } else if (skillName(file)) {
        items.push(source(platform, 'skill', identity, basename(dirname(file)), readText));
      } else if (
        mode === 'catalog' &&
        ['plugin.json', 'openclaw.plugin.json', 'gemini-extension.json'].includes(name)
      ) {
        try {
          const manifest = object(JSON.parse(await readText()));
          const label = String(manifest.name || manifest.id || basename(dirname(file)));
          const content = [label, manifest.version, manifest.description]
            .filter((v) => typeof v === 'string')
            .join('\n');
          items.push(source(platform, 'plugin', identity, label, async () => content));
        } catch (cause) {
          failed(platform, 'plugin')(file, cause);
        }
      } else if (mode === 'notes' && /\.(md|txt)$/i.test(name)) {
        items.push(source(platform, 'note', identity, name, readText));
      }
    }
    for (const [id, copies] of dshSessions) {
      items.push(source('DSH', 'session', id, id, () => dshTranscript(copies)));
    }
  }
  const codex = env.CODEX_HOME || join(home, '.codex'),
    dsh = env.DSH_HOME || join(home, '.dsh');
  const specs: Array<[string, string, string[], string[], string[]]> = [
    ['Codex', codex, ['sessions', 'archived_sessions'], ['skills', 'plugins/cache'], ['memories']],
    ['DSH', dsh, ['sessions'], ['skills', 'plugins'], ['memory', 'memories']],
    [
      'WorkBuddy',
      join(home, '.workbuddy'),
      ['projects', 'sessions'],
      ['skills', 'plugins/cache'],
      ['memory'],
    ],
    [
      'CodeBuddy',
      join(home, '.codebuddy'),
      ['projects', 'sessions'],
      ['skills', 'plugins/cache'],
      ['memory'],
    ],
    [
      'Claude Code',
      env.CLAUDE_CONFIG_DIR || join(home, '.claude'),
      ['projects'],
      ['skills', 'plugins/cache'],
      ['memory'],
    ],
    ['Gemini', join(home, '.gemini'), ['tmp'], ['skills', 'extensions'], ['memory']],
    ['Antigravity', join(home, '.gemini', 'antigravity'), [], ['skills', 'extensions'], ['brain']],
    [
      'OpenClaw',
      env.OPENCLAW_STATE_DIR || join(home, '.openclaw'),
      [],
      ['skills', 'plugin-skills', 'extensions', 'workspace/skills'],
      ['workspace/memory'],
    ],
    ['共享技能', join(home, '.agents'), [], ['skills'], []],
  ];
  for (const [platform, root, sessions, catalogs, notes] of specs) {
    for (const sub of sessions) await directory(platform, root, sub, 'sessions');
    for (const sub of catalogs) await directory(platform, root, sub, 'catalog');
    for (const sub of notes) await directory(platform, root, sub, 'notes');
    const rootNotes =
      platform === 'OpenClaw'
        ? ['workspace/AGENTS.md', 'workspace/MEMORY.md', 'workspace/SOUL.md', 'workspace/USER.md']
        : [
            'AGENTS.md',
            'MEMORY.md',
            ...(platform === 'Claude Code'
              ? ['CLAUDE.md']
              : platform === 'Gemini'
                ? ['GEMINI.md']
                : platform === 'DSH'
                  ? ['DSH.md']
                  : []),
          ];
    for (const name of rootNotes) {
      const path = join(root, name);
      if (
        await realpath(path).then(
          (actual) => relative(path, actual) === '',
          () => false,
        )
      ) {
        items.push(source(platform, 'note', name, basename(name), () => readFile(path, 'utf8')));
      }
    }
  }

  // Cordis profiles declare installed DSH plugins. Only package names and versions are memory.
  const dependencies = new Map<string, Set<string>>();
  for await (const file of files(join(dsh, 'profiles'), failed('DSH', 'plugin'))) {
    if (basename(file) !== 'package.json' || dirname(dirname(file)) !== join(dsh, 'profiles'))
      continue;
    let pkg: Row;
    try {
      pkg = object(JSON.parse(await readFile(file, 'utf8')));
    } catch (cause) {
      failed('DSH', 'plugin')(file, cause);
      continue;
    }
    for (const [name, version] of Object.entries(object(pkg.dependencies))) {
      const profiles = dependencies.get(name) ?? new Set<string>();
      profiles.add(
        basename(dirname(file)) +
          (typeof version === 'string' && /^[~^*0-9a-z.-]+$/i.test(version) ? ' · ' + version : ''),
      );
      dependencies.set(name, profiles);
    }
  }
  for (const [name, profiles] of dependencies)
    items.push(
      source(
        'DSH',
        'plugin',
        name,
        name,
        async () => name + '\n配置：' + [...profiles].sort().join('、'),
      ),
    );

  // WorkBuddy also ships skills under its installation directory, outside the user's skills tree.
  const buddyRoot = join(home, '.workbuddy'),
    buddyFile = join(buddyRoot, 'workbuddy.db');
  if (
    await realpath(buddyFile).then(
      (actual) => relative(buddyFile, actual) === '',
      () => false,
    )
  ) {
    let db: InstanceType<typeof Database> | undefined;
    try {
      db = new Database(buddyFile, { readonly: true, fileMustExist: true });
      if (
        db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='local_skills'").get()
      ) {
        const skills = db
          .prepare('SELECT file_path, name, description FROM local_skills')
          .all() as { file_path: string; name: string; description: string }[];
        for (const skill of skills) {
          const path = resolve(skill.file_path);
          const identity = relative(buddyRoot, path).split(sep).join('/');
          const inSkills =
            /^(skills|plugins\/cache)\//i.test(identity) ||
            /\/resources\/plugins\/workbuddy-builtin\/skills\//i.test(path.split(sep).join('/'));
          const readable =
            inSkills &&
            skillName(path) &&
            (await realpath(path).then(
              (actual) => relative(path, actual) === '',
              () => false,
            ));
          items.push(
            source(
              'WorkBuddy',
              'skill',
              identity,
              skill.name,
              readable
                ? () => readFile(path, 'utf8')
                : async () => [skill.name, skill.description].filter(Boolean).join('\n'),
            ),
          );
        }
      }
    } catch (cause) {
      failed('WorkBuddy', 'skill')(buddyFile, cause);
    } finally {
      db?.close();
    }
  }

  const claw = specs.find(([platform]) => platform === 'OpenClaw')![1];
  const clawAgents = join(claw, 'agents');
  for (const entry of await readdir(clawAgents, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory()) continue;
    const agentRoot = join(clawAgents, entry.name);
    await directory('OpenClaw', agentRoot, 'sessions', 'sessions');
    const file = join(agentRoot, 'agent', 'openclaw-agent.sqlite');
    if (
      await realpath(file).then(
        (p) => relative(file, p) !== '',
        () => true,
      )
    )
      continue;
    const openDb = () => new Database(file, { readonly: true, fileMustExist: true });
    let db: InstanceType<typeof Database> | undefined;
    try {
      db = openDb();
      if (
        !db
          .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='transcript_events'")
          .get()
      )
        continue;
      const ids = db.prepare('SELECT DISTINCT session_id AS id FROM transcript_events').all() as {
        id: string;
      }[];
      for (const { id } of ids)
        items.push(
          source('OpenClaw', 'session', id, id, async () => {
            const snapshot = openDb();
            try {
              const messages: string[] = [];
              for (const row of snapshot
                .prepare('SELECT event_json FROM transcript_events WHERE session_id=? ORDER BY seq')
                .iterate(id) as Iterable<{ event_json: string }>) {
                const text = turn(object(JSON.parse(row.event_json)), 'OpenClaw');
                if (text) messages.push(text);
              }
              return messages.join('\n\n');
            } finally {
              snapshot.close();
            }
          }),
        );
    } catch (cause) {
      failed('OpenClaw', 'session')(file, cause);
    } finally {
      db?.close();
    }
  }
  return [...new Map(items.map((item) => [item.key, item])).values()];
}
