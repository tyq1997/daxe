/**
 * TAN-11217：账号池 / 账户用量前端 API。
 *
 * - Profile 与接力策略走 TAN-11213 的 REST 契约；
 * - api_key 计费账号的密钥走既有 `/api/keys` 加密保险库（provider=account-profile，
 *   label=profileId），响应只有 masked/last4，永不回显明文；
 * - 接力事件从 patrol 日志的 `账号接力` 条目读取（见 relay-events.ts）。
 */
import type { ApiClient } from '../../lib/api.ts';
import type {
  AccountProfile,
  AccountProvider,
  BillingType,
  RelayOrderingStrategy,
  RelayPolicy,
  SessionShareMode,
} from './model.ts';
import type { RelayEventLogRow } from './relay-events.ts';

export const PROFILE_SECRET_PROVIDER = 'account-profile';

export interface AccountApiOptions {
  teamId?: string | null;
}

function teamHeaders(teamId?: string | null): Record<string, string> {
  return teamId ? { 'x-daex-team': teamId } : {};
}

function teamQuery(teamId?: string | null): Record<string, string> {
  return teamId ? { teamId } : {};
}

export interface CreateAccountProfilePayload {
  teamId: string;
  agentId: string;
  provider: AccountProvider;
  label: string;
  profileDir: string;
  sessionShareMode: SessionShareMode;
  billingType: BillingType;
  priority: number;
  enabled?: boolean;
}

export type UpdateAccountProfilePayload = Partial<
  Pick<
    AccountProfile,
    | 'agentId'
    | 'provider'
    | 'label'
    | 'profileDir'
    | 'sessionShareMode'
    | 'billingType'
    | 'priority'
    | 'enabled'
  >
>;

export interface RelayPolicyDraft {
  orderingStrategy: RelayOrderingStrategy;
  candidates: string[];
  maxConcurrentPerVendor: number;
  allowedErrorCodes: string[];
  maxRelaysPerTask: number;
  enabled?: boolean;
}

export interface ProfileQuotaWindow {
  label: string;
  usedPercent: number;
  remainingPercent: number;
  windowSeconds: number;
  resetAfterSeconds: number | null;
  resetAt: string | null;
}

export interface ProfileUsageSnapshot {
  loggedIn: boolean;
  planType?: string | null;
  accountEmail?: string | null;
  vaultSaved?: boolean;
  activeInSystem?: boolean;
  primary?: ProfileQuotaWindow | null;
  secondary?: ProfileQuotaWindow | null;
  checkedAt: string;
  note?: string | null;
  error?: string | null;
}

export async function listAccountProfilesUsage(
  client: ApiClient,
  options: AccountApiOptions & { agentId?: string; refresh?: boolean } = {},
): Promise<Record<string, ProfileUsageSnapshot>> {
  const query: Record<string, string | undefined> = {
    ...teamQuery(options.teamId),
    ...(options.agentId ? { agentId: options.agentId } : {}),
    ...(options.refresh ? { refresh: '1' } : {}),
  };
  try {
    const body = await client.get<{ items?: Record<string, ProfileUsageSnapshot> }>('/api/account-profiles/usage', {
      query,
      headers: teamHeaders(options.teamId),
    });
    return body.items ?? {};
  } catch {
    return {};
  }
}

export async function listAccountProfiles(
  client: ApiClient,
  options: AccountApiOptions & { agentId?: string } = {},
): Promise<AccountProfile[]> {
  const query: Record<string, string> = {
    ...teamQuery(options.teamId),
    ...(options.agentId ? { agentId: options.agentId } : {}),
  };
  const body = await client.get<{ items?: AccountProfile[] }>('/api/account-profiles', {
    query,
    headers: teamHeaders(options.teamId),
  });
  return body.items ?? [];
}

export async function createAccountProfile(
  client: ApiClient,
  input: CreateAccountProfilePayload,
): Promise<AccountProfile> {
  return client.post<AccountProfile>('/api/account-profiles', input, {
    headers: teamHeaders(input.teamId),
  });
}

export async function updateAccountProfile(
  client: ApiClient,
  id: string,
  patch: UpdateAccountProfilePayload,
  teamId?: string | null,
): Promise<AccountProfile> {
  return client.patch<AccountProfile>(
    `/api/account-profiles/${encodeURIComponent(id)}`,
    patch,
    { headers: teamHeaders(teamId) },
  );
}

export async function deleteAccountProfile(
  client: ApiClient,
  id: string,
  teamId?: string | null,
): Promise<void> {
  await client.delete<{ ok: boolean }>(`/api/account-profiles/${encodeURIComponent(id)}`, {
    headers: teamHeaders(teamId),
  });
}

export async function setAccountProfileEnabled(
  client: ApiClient,
  id: string,
  enabled: boolean,
  teamId?: string | null,
): Promise<AccountProfile> {
  return client.post<AccountProfile>(
    `/api/account-profiles/${encodeURIComponent(id)}/${enabled ? 'enable' : 'disable'}`,
    {},
    { headers: teamHeaders(teamId) },
  );
}

export interface ProfileWebLoginResult {
  ok: boolean;
  launched: boolean;
  resolvedDir?: string;
  command?: string;
  authUrl?: string | null;
  userCode?: string | null;
  message: string;
}

export async function launchProfileWebLogin(
  client: ApiClient,
  id: string,
  teamId?: string | null,
): Promise<ProfileWebLoginResult> {
  return client.post<ProfileWebLoginResult>(
    `/api/account-profiles/${encodeURIComponent(id)}/login`,
    {},
    { headers: teamHeaders(teamId) },
  );
}

export async function saveAntigravityAccountSnapshot(
  client: ApiClient,
  id: string,
  teamId?: string | null,
): Promise<{ ok: boolean; email: string; savedAt: string }> {
  return client.post<{ ok: boolean; email: string; savedAt: string }>(
    `/api/account-profiles/${encodeURIComponent(id)}/antigravity/save`,
    {},
    { headers: teamHeaders(teamId) },
  );
}

export async function activateAntigravityAccountProfile(
  client: ApiClient,
  id: string,
  teamId?: string | null,
): Promise<{ ok: boolean; email: string; savedAt: string }> {
  return client.post<{ ok: boolean; email: string; savedAt: string }>(
    `/api/account-profiles/${encodeURIComponent(id)}/antigravity/activate`,
    {},
    { headers: teamHeaders(teamId) },
  );
}

export async function resetAccountProfile(
  client: ApiClient,
  id: string,
  teamId?: string | null,
): Promise<AccountProfile> {
  return client.post<AccountProfile>(
    `/api/account-profiles/${encodeURIComponent(id)}/reset`,
    {},
    { headers: teamHeaders(teamId) },
  );
}

export async function listRelayPolicies(
  client: ApiClient,
  options: AccountApiOptions & { projectId?: string } = {},
): Promise<RelayPolicy[]> {
  const body = await client.get<{ items?: RelayPolicy[] }>('/api/relay-policies', {
    query: {
      ...teamQuery(options.teamId),
      ...(options.projectId ? { projectId: options.projectId } : {}),
    },
    headers: teamHeaders(options.teamId),
  });
  return body.items ?? [];
}

export async function createRelayPolicy(
  client: ApiClient,
  input: RelayPolicyDraft & { teamId?: string | null; projectId?: string | null },
): Promise<RelayPolicy> {
  return client.post<RelayPolicy>(
    '/api/relay-policies',
    {
      ...(input.teamId ? { teamId: input.teamId } : {}),
      ...(input.projectId ? { projectId: input.projectId } : {}),
      orderingStrategy: input.orderingStrategy,
      candidates: input.candidates,
      maxConcurrentPerVendor: input.maxConcurrentPerVendor,
      allowedErrorCodes: input.allowedErrorCodes,
      maxRelaysPerTask: input.maxRelaysPerTask,
      enabled: input.enabled ?? true,
    },
    { headers: teamHeaders(input.teamId) },
  );
}

export async function updateRelayPolicy(
  client: ApiClient,
  id: string,
  patch: RelayPolicyDraft,
  teamId?: string | null,
): Promise<RelayPolicy> {
  return client.patch<RelayPolicy>(
    `/api/relay-policies/${encodeURIComponent(id)}`,
    {
      orderingStrategy: patch.orderingStrategy,
      candidates: patch.candidates,
      maxConcurrentPerVendor: patch.maxConcurrentPerVendor,
      allowedErrorCodes: patch.allowedErrorCodes,
      maxRelaysPerTask: patch.maxRelaysPerTask,
      enabled: patch.enabled ?? true,
    },
    { headers: teamHeaders(teamId) },
  );
}

export async function listRelayEventLogs(
  client: ApiClient,
  options: AccountApiOptions & { issueId?: string; limit?: number } = {},
): Promise<RelayEventLogRow[]> {
  const query: Record<string, string | number> = {
    ...teamQuery(options.teamId),
    ...(options.issueId ? { issueId: options.issueId } : {}),
  };
  if (options.limit !== undefined) query.limit = options.limit;
  const body = await client.get<{ items?: RelayEventLogRow[] }>('/api/account-relay-events', {
    query,
    headers: teamHeaders(options.teamId),
  });
  return body.items ?? [];
}

export interface ProfileSecretView {
  id: string;
  provider: string;
  label: string;
  masked: string;
  last4?: string;
}

/** `/api/keys` 返回数组；失败（无权限/旧服务端）按「暂无记录」降级，不阻塞账号池。 */
export async function listProfileSecrets(client: ApiClient): Promise<ProfileSecretView[]> {
  try {
    const body = await client.get<ProfileSecretView[]>('/api/keys', {
      query: { provider: PROFILE_SECRET_PROVIDER },
      retries: 0,
    });
    return Array.isArray(body) ? body : [];
  } catch {
    return [];
  }
}

export function profileSecretMap(
  secrets: readonly ProfileSecretView[],
): Map<string, ProfileSecretView> {
  const map = new Map<string, ProfileSecretView>();
  for (const secret of secrets) {
    if (secret.provider === PROFILE_SECRET_PROVIDER) map.set(secret.label, secret);
  }
  return map;
}

/** 新建或轮换 API Key：明文只出现在本次请求体里，响应只拿 masked。 */
export async function storeProfileSecret(
  client: ApiClient,
  profileId: string,
  secret: string,
  existingId?: string | null,
): Promise<ProfileSecretView> {
  if (existingId) {
    return client.patch<ProfileSecretView>(`/api/keys/${encodeURIComponent(existingId)}`, {
      secret,
    });
  }
  return client.post<ProfileSecretView>('/api/keys', {
    provider: PROFILE_SECRET_PROVIDER,
    label: profileId,
    secret,
  });
}

export async function deleteProfileSecret(client: ApiClient, keyId: string): Promise<void> {
  try {
    await client.delete(`/api/keys/${encodeURIComponent(keyId)}`, { retries: 0 });
  } catch {
    // 保险库清理失败不阻塞 Profile 删除；孤儿密文不会回显，可由后续清理任务处理。
  }
}
