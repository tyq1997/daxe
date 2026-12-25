import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  createDefaultProjectTypeRegistry,
  DesignPresetSchema,
  STUDIO_PROJECT_TYPES,
  studioSchemas,
  TemplateManifestSchema,
  TemplateRegistryIndexSchema,
  TemplateSourceDescriptorSchema,
  TemplateSourceResolverRegistry,
  TemplateVersionSchema,
  toStudioJsonSchemas,
  type TemplateSourceResolver,
} from '../src/index.ts';

const now = '2026-12-24T03:45:00.000Z';
const sha256 = 'a'.repeat(64);

test('ProjectTypeRegistry 默认仅开放 web，支持查询与扩展注册', () => {
  const registry = createDefaultProjectTypeRegistry();

  // 6 大顶层类型均已注册
  const all = registry.list();
  assert.deepEqual(
    all.map((d) => d.type),
    [...STUDIO_PROJECT_TYPES],
  );

  // 首发仅启用 web
  const enabled = registry.list({ enabledOnly: true });
  assert.deepEqual(
    enabled.map((d) => d.id),
    ['web'],
  );
  assert.equal(registry.isEnabled('web'), true);
  assert.equal(registry.isEnabled('app'), false);
  assert.equal(registry.get('game')?.status, 'coming_soon');

  // 扩展注册自定义子类（不修改原有闭集 StudioProjectType）
  const registered = registry.register({
    id: 'miniapp-wechat',
    type: 'app',
    name: '微信小程序',
    shortName: '小程序',
    status: 'beta',
    enabled: true,
    defaultPreviewKind: 'device-stream',
    supportedPreviewKinds: ['device-stream', 'web'],
    supportedAdapters: ['wechat-miniapp'],
    defaultPlatforms: ['miniapp'],
    order: 25,
  });
  assert.equal(registered.id, 'miniapp-wechat');
  assert.equal(registry.isEnabled('miniapp-wechat'), true);
  assert.deepEqual(
    registry.list({ enabledOnly: true }).map((d) => d.id),
    ['web', 'miniapp-wechat'],
  );

  // 未显式 override 重复注册抛错，显式 override 升级内置 app 占位成功
  assert.throws(() => registry.register({ ...registered }), /已存在/);
  registry.register(
    {
      type: 'app',
      name: '桌面与移动 App',
      shortName: 'App',
      status: 'beta',
      enabled: true,
      defaultPreviewKind: 'device-stream',
      supportedPreviewKinds: ['device-stream', 'window-capture'],
      supportedAdapters: ['electron-app'],
      defaultPlatforms: ['desktop'],
      order: 20,
    },
    { override: true },
  );
  assert.equal(registry.isEnabled('app'), true);
  assert.equal(registry.get('app')?.status, 'beta');

  // 非法描述符校验：enabled=true 不能为 coming_soon，defaultPreviewKind 必须在 supportedPreviewKinds 中
  assert.throws(
    () =>
      registry.register({
        id: 'bad-status',
        type: 'custom',
        name: 'Bad',
        shortName: 'Bad',
        status: 'coming_soon',
        enabled: true,
        defaultPreviewKind: 'web',
        supportedPreviewKinds: ['web'],
      }),
    /coming_soon/,
  );
  assert.throws(
    () =>
      registry.register({
        id: 'bad-preview',
        type: 'custom',
        name: 'Bad Preview',
        shortName: 'Bad',
        status: 'beta',
        enabled: true,
        defaultPreviewKind: 'api-console',
        supportedPreviewKinds: ['web'],
      }),
    /supportedPreviewKinds/,
  );

  // clone 隔离互不污染
  const cloned = registry.clone();
  cloned.unregister('miniapp-wechat');
  assert.equal(cloned.has('miniapp-wechat'), false);
  assert.equal(registry.has('miniapp-wechat'), true);
});

test('TemplateManifest（template.json）校验合法清单与边界报错', () => {
  const manifest = TemplateManifestSchema.parse({
    id: 'web-react-vite',
    name: 'React + Vite 现代官网',
    description: 'React 19 + Vite + Tailwind v4 官方基础模板',
    version: '1.0.0',
    adapter: 'vite-web',
    tags: ['react', 'vite', 'tailwind'],
    variables: [
      {
        key: 'projectTitle',
        label: '站点标题',
        type: 'string',
        required: true,
        defaultValue: 'My App',
      },
      { key: 'enableDarkMode', label: '默认暗色模式', type: 'boolean', defaultValue: false },
      {
        key: 'layoutStyle',
        label: '布局风格',
        type: 'select',
        defaultValue: 'centered',
        options: [
          { label: '居中', value: 'centered' },
          { label: '宽屏', value: 'wide' },
        ],
      },
    ],
    declarations: {
      dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0' },
      devDependencies: { vite: '^6.0.0' },
      scripts: { dev: 'vite', build: 'vite build' },
    },
  });
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.projectType, 'web');
  assert.equal(manifest.sourceType, 'builtin');
  assert.equal(manifest.visibility, 'public');
  assert.equal(manifest.filesRoot, 'files');

  // 非法版本号
  assert.throws(
    () =>
      TemplateManifestSchema.parse({
        id: 'web-bad-ver',
        name: 'Bad',
        version: 'v1.0',
        adapter: 'vite-web',
      }),
    /SemVer/,
  );

  // 重复变量 key
  assert.throws(
    () =>
      TemplateManifestSchema.parse({
        id: 'web-dup-var',
        name: 'Dup Var',
        version: '1.0.0',
        adapter: 'vite-web',
        variables: [
          { key: 'title', label: 'A' },
          { key: 'title', label: 'B' },
        ],
      }),
    /重复 key/,
  );

  // select 缺少 options 或默认值不在 options 中
  assert.throws(
    () =>
      TemplateManifestSchema.parse({
        id: 'web-bad-select',
        name: 'Bad Select',
        version: '1.0.0',
        adapter: 'vite-web',
        variables: [{ key: 'theme', label: '主题', type: 'select' }],
      }),
    /至少提供一个可选项/,
  );

  // filesRoot 路径穿越
  assert.throws(
    () =>
      TemplateManifestSchema.parse({
        id: 'web-traversal',
        name: 'Bad Path',
        version: '1.0.0',
        adapter: 'vite-web',
        filesRoot: '../outside',
      }),
    /安全相对路径/,
  );
});

test('TemplateSourceDescriptor、TemplateVersion 与 TemplateSourceResolverRegistry', async () => {
  const builtin = TemplateSourceDescriptorSchema.parse({
    sourceType: 'builtin',
    uri: 'builtin://web-react-vite',
  });
  assert.equal(builtin.sourceType, 'builtin');

  const upload = TemplateSourceDescriptorSchema.parse({
    sourceType: 'upload_zip',
    archiveId: 'arch-01',
    fileName: 'starter.zip',
    sha256,
    sizeBytes: 20480,
  });
  assert.equal(upload.sourceType, 'upload_zip');

  const git = TemplateSourceDescriptorSchema.parse({
    sourceType: 'git_repo',
    repoUrl: 'https://gitee.com/example/starter.git',
    ref: 'main',
    subdir: 'templates/web',
  });
  assert.equal(git.sourceType, 'git_repo');

  // 非法 builtin URI 与非安全 git subdir
  assert.throws(() =>
    TemplateSourceDescriptorSchema.parse({ sourceType: 'builtin', uri: 'file:///etc/passwd' }),
  );
  assert.throws(() =>
    TemplateSourceDescriptorSchema.parse({
      sourceType: 'git_repo',
      repoUrl: 'https://gitee.com/example/starter.git',
      subdir: '../../etc',
    }),
  );

  const manifest = TemplateManifestSchema.parse({
    id: 'web-react-vite',
    name: 'React Vite',
    version: '1.0.0',
    adapter: 'vite-web',
  });
  const version = TemplateVersionSchema.parse({
    id: 'ver-1',
    templateId: 'web-react-vite',
    version: '1.0.0',
    source: builtin,
    manifest,
    sha256,
    publishedAt: now,
  });
  assert.equal(version.version, '1.0.0');

  const resolverRegistry = new TemplateSourceResolverRegistry();
  const builtinResolver: TemplateSourceResolver = {
    sourceType: 'builtin',
    canResolve: (src) => src.sourceType === 'builtin',
    async resolve() {
      return {
        manifest,
        sourceType: 'builtin',
        files: [{ relativePath: 'index.html', content: '<h1/>' }],
      };
    },
  };
  resolverRegistry.register(builtinResolver);
  const resolved = await resolverRegistry.resolve({
    templateId: 'web-react-vite',
    source: builtin,
  });
  assert.equal(resolved.manifest.id, 'web-react-vite');
  assert.equal(resolved.files?.length, 1);

  assert.throws(
    () => resolverRegistry.resolve({ templateId: 'custom', source: upload }),
    /未找到支持模板源类型/,
  );
});

test('TemplateRegistryIndex 兼容原生 templates[] 与外部 shadcn 风格 items[] 索引', () => {
  const nativeIndex = TemplateRegistryIndexSchema.parse({
    name: 'Daxe Official Registry',
    homepage: 'https://www.daxe.online',
    updatedAt: now,
    templates: [
      {
        id: 'web-react-vite',
        name: 'React Vite Starter',
        version: '1.0.0',
        downloadUrl: 'https://cdn.daxe.online/templates/web-react-vite-1.0.0.zip',
        sha256,
        tags: ['react', 'vite'],
      },
    ],
  });
  assert.equal(nativeIndex.templates.length, 1);
  assert.equal(nativeIndex.templates[0]?.projectType, 'web');

  // 兼容外部 shadcn-style items[] 格式
  const externalIndex = TemplateRegistryIndexSchema.parse({
    $schema: 'https://ui.shadcn.com/schema/registry.json',
    name: 'Community UI Registry',
    items: [
      {
        name: 'saas-dashboard',
        title: 'SaaS Dashboard Kit',
        description: 'Clean dashboard starter',
        manifestUrl: 'https://example.com/registry/saas-dashboard.json',
        tags: ['dashboard'],
      },
    ],
  });
  assert.equal(externalIndex.templates.length, 1);
  assert.equal(externalIndex.templates[0]?.id, 'saas-dashboard');
  assert.equal(externalIndex.templates[0]?.name, 'SaaS Dashboard Kit');

  // 缺少来源字段必须报错
  assert.throws(
    () =>
      TemplateRegistryIndexSchema.parse({
        name: 'Broken Registry',
        templates: [{ id: 'no-source', name: 'No Source' }],
      }),
    /至少需要提供 downloadUrl/,
  );

  // 重复模板 ID 必须报错
  assert.throws(
    () =>
      TemplateRegistryIndexSchema.parse({
        name: 'Dup Registry',
        templates: [
          { id: 'dup', name: 'A', downloadUrl: 'https://example.com/a.zip' },
          { id: 'dup', name: 'B', downloadUrl: 'https://example.com/b.zip' },
        ],
      }),
    /重复的模板 ID/,
  );
});

test('DesignPreset 校验与 JSON Schema 导出及零 Node 副作用检查', () => {
  const preset = DesignPresetSchema.parse({
    id: 'minimal-mono',
    name: '极简黑白',
    description: '高对比度黑白极简编辑风格',
    category: 'minimal',
    themeMode: 'both',
    palette: {
      background: '#ffffff',
      foreground: '#0a0a0a',
      primary: '#111111',
      border: '#e5e5e5',
    },
    typography: {
      fontSans: 'Inter, system-ui, sans-serif',
      fontMono: 'JetBrains Mono, monospace',
    },
    tailwindThemeCss: '@theme { --color-primary: #111111; }',
    designMarkdown: '# Minimal Mono Design System\n\nUse crisp borders and high contrast.',
    previewSwatches: ['#ffffff', '#0a0a0a', '#111111'],
  });
  assert.equal(preset.visibility, 'public');
  assert.equal(preset.version, '1.0.0');

  assert.throws(
    () =>
      DesignPresetSchema.parse({
        id: 'empty-md',
        name: 'Empty',
        palette: { background: '#fff', foreground: '#000', primary: '#000' },
        typography: { fontSans: 'Inter' },
        designMarkdown: '   ',
      }),
    /designMarkdown/,
  );

  // 所有已注册 Schema 均可成功导出 JSON Schema
  const jsonSchemas = toStudioJsonSchemas();
  for (const key of Object.keys(studioSchemas) as (keyof typeof studioSchemas)[]) {
    assert.equal(typeof jsonSchemas[key], 'object');
    assert.ok(jsonSchemas[key] !== null);
  }

  // 验证 src/ 下所有源码文件零 `node:` 导入与零 Node 专属全局副作用
  const srcDir = join(import.meta.dirname, '..', 'src');
  const srcFiles = readdirSync(srcDir).filter((f) => f.endsWith('.ts') && !f.endsWith('.d.ts'));
  assert.ok(srcFiles.length >= 6);
  for (const file of srcFiles) {
    const content = readFileSync(join(srcDir, file), 'utf8');
    assert.doesNotMatch(content, /from\s+['"]node:/, `${file} 不得导入 node:* 模块`);
    assert.doesNotMatch(
      content,
      /\bprocess\.(?:env|cwd|platform|argv|exit)\b/,
      `${file} 不得依赖 Node process 全局变量`,
    );
  }
});
