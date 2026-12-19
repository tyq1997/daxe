import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import prettier from 'eslint-config-prettier';
import globals from 'globals';

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/stage/**',
      '**/.deploy-*/**',
      '**/node_modules/**',
      '**/node_modules.*/**',
      '**/coverage/**',
      '**/*.d.ts',
      // 聊天页测试的临时编译目录，可能被并行测试留在工作树里。
      '**/.tmp-chat-page-*/**',
      'apps/web/.tmp-{assignee,detail-team,properties}-*/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  prettier,
  {
    languageOptions: {
      globals: { ...globals.node, ...globals.browser },
    },
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      '@typescript-eslint/consistent-type-imports': 'error',
      'no-console': 'off',
    },
  },
);
