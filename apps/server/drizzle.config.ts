import { defineConfig } from 'drizzle-kit';

/**
 * drizzle-kit 只用于开发期生成/查看 schema；运行时迁移由 src/db/migrate.ts 执行。
 * 生产/开发路径规则见 src/db/client.ts。
 */
export default defineConfig({
  dialect: 'sqlite',
  schema: './src/db/schema.ts',
  out: './drizzle',
  dbCredentials: {
    url: process.env['DAEX_DB_PATH'] ?? '.data/daex.db',
  },
  strict: true,
  verbose: true,
});
