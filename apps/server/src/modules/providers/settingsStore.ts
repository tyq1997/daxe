import { eq } from 'drizzle-orm';
import type { DbHandle } from '../../db/client.ts';
import { providerSettings } from '../../db/schema.ts';

/** provider 设置（UI 状态），不含密钥。 */
export interface ProviderSettings {
  provider: string;
  baseUrl: string;
  model: string;
  note: string;
  isDefault: boolean;
  status: 'untested' | 'ok' | 'error';
  latencyMs: number | null;
  testedModel: string | null;
  errorMessage: string | null;
  updatedAt: string;
}

export interface SettingsPatch {
  baseUrl?: string;
  model?: string;
  note?: string;
  isDefault?: boolean;
  status?: 'untested' | 'ok' | 'error';
  latencyMs?: number | null;
  testedModel?: string | null;
  errorMessage?: string | null;
}

function toView(row: typeof providerSettings.$inferSelect): ProviderSettings {
  return {
    provider: row.provider,
    baseUrl: row.baseUrl,
    model: row.model,
    note: row.note,
    isDefault: row.isDefault,
    status: row.status as ProviderSettings['status'],
    latencyMs: row.latencyMs ?? null,
    testedModel: row.testedModel ?? null,
    errorMessage: row.errorMessage ?? null,
    updatedAt: row.updatedAt,
  };
}

export class ProviderSettingsStore {
  private readonly handle: DbHandle;
  private readonly now: () => Date;

  constructor(handle: DbHandle, now: () => Date = () => new Date()) {
    this.handle = handle;
    this.now = now;
  }

  list(): ProviderSettings[] {
    return this.handle.db.select().from(providerSettings).all().map(toView);
  }

  get(provider: string): ProviderSettings | undefined {
    const row = this.handle.db
      .select()
      .from(providerSettings)
      .where(eq(providerSettings.provider, provider))
      .get();
    return row ? toView(row) : undefined;
  }

  /** 保证默认项唯一：设默认前先清空其他行。 */
  upsert(provider: string, patch: SettingsPatch): ProviderSettings {
    const timestamp = this.now().toISOString();
    const apply = this.handle.sqlite.transaction(() => {
      if (patch.isDefault === true) {
        this.handle.sqlite
          .prepare('UPDATE provider_settings SET is_default = 0 WHERE provider <> ?')
          .run(provider);
      }
      const existing = this.handle.db
        .select()
        .from(providerSettings)
        .where(eq(providerSettings.provider, provider))
        .get();
      const next = {
        provider,
        baseUrl: patch.baseUrl ?? existing?.baseUrl ?? '',
        model: patch.model ?? existing?.model ?? '',
        note: patch.note ?? existing?.note ?? '',
        isDefault: patch.isDefault ?? existing?.isDefault ?? false,
        status: patch.status ?? existing?.status ?? 'untested',
        latencyMs: patch.latencyMs === undefined ? (existing?.latencyMs ?? null) : patch.latencyMs,
        testedModel:
          patch.testedModel === undefined ? (existing?.testedModel ?? null) : patch.testedModel,
        errorMessage:
          patch.errorMessage === undefined ? (existing?.errorMessage ?? null) : patch.errorMessage,
        updatedAt: timestamp,
      };
      if (existing) {
        this.handle.db
          .update(providerSettings)
          .set(next)
          .where(eq(providerSettings.provider, provider))
          .run();
      } else {
        this.handle.db.insert(providerSettings).values(next).run();
      }
    });
    apply();
    return this.get(provider) as ProviderSettings;
  }

  remove(provider: string): void {
    this.handle.db.delete(providerSettings).where(eq(providerSettings.provider, provider)).run();
  }

  defaultProvider(): string | null {
    const row = this.handle.sqlite
      .prepare('SELECT provider FROM provider_settings WHERE is_default = 1 LIMIT 1')
      .get() as { provider: string } | undefined;
    return row?.provider ?? null;
  }
}