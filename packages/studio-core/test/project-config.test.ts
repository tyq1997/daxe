import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createDefaultStudioProjectConfig,
  findPlaintextSecretViolations,
  parseStudioProjectYaml,
  safeParseStudioProjectYaml,
  serializeStudioProjectYaml,
  STUDIO_DESIGN_SYSTEM_DEFAULT_PATH,
  STUDIO_RULES_DEFAULT_PATH,
  StudioProjectConfigError,
} from '../src/index.ts';

test('.daxe/project.yaml 最小合法配置可解析并填充完整默认值', () => {
  const yaml = `
schemaVersion: 1
project:
  name: 我的官网
services:
  - id: web
    adapter: vite-web
`;
  const config = parseStudioProjectYaml(yaml);
  assert.equal(config.schemaVersion, 1);
  assert.equal(config.project.name, '我的官网');
  assert.equal(config.project.type, 'web');
  assert.deepEqual(config.platforms, []);
  assert.equal(config.services.length, 1);
  assert.equal(config.services[0]?.role, 'frontend');
  assert.equal(config.services[0]?.cwd, '.');
  assert.equal(config.services[0]?.packageManager, 'pnpm');
  assert.equal(config.services[0]?.host, '127.0.0.1');
  assert.equal(config.services[0]?.healthcheckPath, '/');
  assert.equal(config.services[0]?.autoStart, true);
  assert.deepEqual(config.services[0]?.dependsOn, []);
  assert.equal(config.design.systemFile, STUDIO_DESIGN_SYSTEM_DEFAULT_PATH);
  assert.equal(config.design.themeMode, 'system');
  assert.equal(config.preview.kind, 'web');
  assert.equal(config.preview.defaultRoute, '/');
  assert.equal(config.preview.defaultViewport, 'desktop');
  assert.equal(config.preview.injectBridge, true);
  assert.equal(config.git.autoInit, true);
  assert.equal(config.git.snapshotBeforeAiEdit, true);
  assert.equal(config.agents.rulesFile, STUDIO_RULES_DEFAULT_PATH);
  assert.equal(config.agents.autoVerifyAfterEdit, true);
});

test('.daxe/project.yaml 多平台与多服务配置往返序列化保持一致', () => {
  const original = {
    schemaVersion: 1 as const,
    project: {
      name: 'SaaS Portal',
      slug: 'saas-portal',
      type: 'web' as const,
      templateId: 'web-admin-vite',
      templateVersion: '1.2.0',
      daxeProjectId: 'proj-001',
    },
    platforms: [
      {
        id: 'web',
        target: 'web' as const,
        label: 'Web 控制台',
        enabled: true,
        entryServiceId: 'web',
      },
      {
        id: 'api',
        target: 'server' as const,
        label: 'API 服务',
        enabled: true,
        entryServiceId: 'api',
      },
    ],
    services: [
      {
        id: 'api',
        name: 'Backend API',
        role: 'backend' as const,
        adapter: 'node-server',
        cwd: 'apps/api',
        packageManager: 'pnpm' as const,
        commands: {
          install: 'pnpm install',
          dev: 'pnpm dev',
          build: 'pnpm build',
          test: 'pnpm test',
        },
        port: 4000,
        healthcheckPath: '/health',
        envRef: {
          DATABASE_URL: 'secret://project/saas-portal/database-url',
          OPENAI_API_KEY: 'secret://vault/openai/default',
        },
      },
      {
        id: 'web',
        name: 'Web Frontend',
        role: 'frontend' as const,
        adapter: 'vite-web',
        cwd: 'apps/web',
        packageManager: 'pnpm' as const,
        commands: {
          dev: 'pnpm dev --port 5173',
          build: 'pnpm build',
          preview: 'pnpm preview',
        },
        port: 5173,
        envRef: 'secret://project/saas-portal/web-bundle',
        dependsOn: ['api'],
      },
    ],
    design: {
      systemFile: '.daxe/DESIGN.md',
      presetId: 'modern-saas',
      themeMode: 'light' as const,
    },
    preview: {
      kind: 'web' as const,
      defaultServiceId: 'web',
      defaultRoute: '/dashboard',
      defaultViewport: 'desktop' as const,
      autoOpen: true,
      injectBridge: true,
      idleTimeoutSec: 1800,
    },
    git: {
      autoInit: true,
      snapshotBeforeAiEdit: true,
      defaultBranch: 'main',
      ignorePatterns: ['dist/', '.env'],
    },
    agents: {
      rulesFile: '.daxe/rules.md',
      defaultAgentId: 'agent-codex',
      autoVerifyAfterEdit: true,
      capturePreviewOnVerify: true,
      allowAutoInstallDeps: false,
    },
  };

  const serialized = serializeStudioProjectYaml(original);
  assert.match(serialized, /schemaVersion: 1/);
  assert.match(serialized, /secret:\/\/project\/saas-portal\/database-url/);

  const reparsed = parseStudioProjectYaml(serialized);
  assert.deepEqual(reparsed, parseStudioProjectYaml(serializeStudioProjectYaml(reparsed)));
  assert.equal(reparsed.services.length, 2);
  assert.equal(reparsed.services[1]?.dependsOn[0], 'api');
  assert.equal(reparsed.preview.defaultServiceId, 'web');
});

test('createDefaultStudioProjectConfig 生成合法 Web 默认配置并可序列化', () => {
  const cfg = createDefaultStudioProjectConfig({
    name: 'Demo Landing',
    slug: 'demo-landing',
    designPresetId: 'minimal-mono',
    templateId: 'web-react-vite',
    templateVersion: '1.0.0',
    devCommand: 'pnpm dev',
    buildCommand: 'pnpm build',
  });
  assert.equal(cfg.platforms[0]?.entryServiceId, 'web');
  assert.equal(cfg.preview.defaultServiceId, 'web');
  assert.equal(cfg.design.presetId, 'minimal-mono');
  const yaml = serializeStudioProjectYaml(cfg, { includeHeaderComment: false });
  assert.deepEqual(parseStudioProjectYaml(yaml), cfg);
});

test('.daxe/project.yaml 拦截非法版本、空服务、重复 ID、未知依赖与路径穿越', () => {
  const badVersion = safeParseStudioProjectYaml(`
schemaVersion: 2
project:
  name: Demo
services:
  - id: web
    adapter: vite-web
`);
  assert.equal(badVersion.success, false);
  if (!badVersion.success) {
    assert.equal(badVersion.error.code, 'SCHEMA_VALIDATION');
  }

  const emptyServices = safeParseStudioProjectYaml(`
schemaVersion: 1
project:
  name: Demo
services: []
`);
  assert.equal(emptyServices.success, false);

  const dupServices = safeParseStudioProjectYaml(`
schemaVersion: 1
project:
  name: Demo
services:
  - id: web
    adapter: vite-web
  - id: web
    adapter: generic-web
`);
  assert.equal(dupServices.success, false);
  if (!dupServices.success) {
    assert.match(dupServices.error.message, /重复的服务 ID/);
  }

  const unknownDep = safeParseStudioProjectYaml(`
schemaVersion: 1
project:
  name: Demo
services:
  - id: web
    adapter: vite-web
    dependsOn: [missing-api]
preview:
  defaultServiceId: ghost
`);
  assert.equal(unknownDep.success, false);
  if (!unknownDep.success) {
    assert.match(unknownDep.error.message, /未知服务 ID/);
  }

  const traversal = safeParseStudioProjectYaml(`
schemaVersion: 1
project:
  name: Demo
services:
  - id: web
    adapter: vite-web
    cwd: ../../etc
design:
  systemFile: /etc/passwd
`);
  assert.equal(traversal.success, false);
  if (!traversal.success) {
    assert.match(traversal.error.message, /安全相对路径/);
  }
});

test('.daxe/project.yaml 严禁落明文密钥，仅允许 secret:// 引用', () => {
  // 1. envRef 写入明文字符串
  const plainEnvRef = safeParseStudioProjectYaml(`
schemaVersion: 1
project:
  name: Demo
services:
  - id: web
    adapter: vite-web
    envRef:
      OPENAI_API_KEY: sk-live-1234567890abcdef123456
`);
  assert.equal(plainEnvRef.success, false);
  if (!plainEnvRef.success) {
    assert.equal(plainEnvRef.error.code, 'PLAINTEXT_SECRET');
  }

  // 2. 非法 env 字段
  const rawEnvBlock = safeParseStudioProjectYaml(`
schemaVersion: 1
project:
  name: Demo
services:
  - id: web
    adapter: vite-web
    env:
      SECRET: abc
`);
  assert.equal(rawEnvBlock.success, false);
  if (!rawEnvBlock.success) {
    assert.equal(rawEnvBlock.error.code, 'PLAINTEXT_SECRET');
  }

  // 3. secret:// 中试图路径穿越
  const badSecretRef = safeParseStudioProjectYaml(`
schemaVersion: 1
project:
  name: Demo
services:
  - id: web
    adapter: vite-web
    envRef: secret://vault/../master
`);
  assert.equal(badSecretRef.success, false);
  if (!badSecretRef.success) {
    assert.equal(badSecretRef.error.code, 'SCHEMA_VALIDATION');
  }

  // 4. extensions 中写入明文 apiKey 被拦截，而 secret:// 引用放行
  const violations = findPlaintextSecretViolations({
    extensions: { custom: { apiKey: 'plain-key-123' } },
  });
  assert.equal(violations.length, 1);

  const allowedViolations = findPlaintextSecretViolations({
    extensions: { custom: { apiKey: 'secret://vault/custom/key' } },
  });
  assert.equal(allowedViolations.length, 0);

  // 5. 序列化同样拒绝明文密钥
  assert.throws(
    () =>
      serializeStudioProjectYaml({
        schemaVersion: 1,
        project: { name: 'Demo' },
        services: [
          {
            id: 'web',
            adapter: 'vite-web',
            envRef: { TOKEN: 'ghp_1234567890abcdefghij123456' },
          },
        ],
      }),
    StudioProjectConfigError,
  );
});

test('.daxe/project.yaml 非法 YAML 语法与空内容给出明确错误码', () => {
  const empty = safeParseStudioProjectYaml('   ');
  assert.equal(empty.success, false);
  if (!empty.success) assert.equal(empty.error.code, 'INVALID_DOCUMENT');

  const syntaxErr = safeParseStudioProjectYaml('schemaVersion: [unclosed');
  assert.equal(syntaxErr.success, false);
  if (!syntaxErr.success) assert.equal(syntaxErr.error.code, 'YAML_SYNTAX');

  const arrayRoot = safeParseStudioProjectYaml('- a\n- b\n');
  assert.equal(arrayRoot.success, false);
  if (!arrayRoot.success) assert.equal(arrayRoot.error.code, 'INVALID_DOCUMENT');
});
