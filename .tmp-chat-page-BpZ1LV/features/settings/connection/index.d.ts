import { type SessionClient } from '../../auth/session.ts';
export type McpBinding = 'local' | 'remote';
export type McpScope = 'read' | 'write';
export interface McpConnectionConfig {
    endpoint: string;
    header: string;
    credentialRef: string;
    credentialKind: 'mcp_token' | 'worker_key';
    mcpJson: Record<string, unknown>;
    installSteps: string[];
    binding: McpBinding;
    scopes: readonly McpScope[];
    teamIds: readonly string[];
    remoteNotice: string;
    restriction: string | null;
}
export interface McpConnection {
    id: string;
    name: string;
    platformId: string;
    mode: 'native' | 'bridge';
    credentialId: string | null;
    agentId: string | null;
    scopes: McpScope[];
    teamIds: string[];
    createdAt: string;
    expiresAt: string | null;
    status: 'active' | 'expired';
    connection: McpConnectionConfig;
}
export interface McpConnectionList {
    remoteEnabled: boolean;
    items: McpConnection[];
}
export interface McpConnectionIssued {
    id: string;
    token: string;
    connection: McpConnectionConfig;
}
export interface McpConnectionTest {
    endpoint: string;
    discovery: {
        ok: boolean;
        tools: string[];
        detail?: string;
    };
    write: {
        permitted: boolean;
        detail: string;
        dependency?: string;
    };
}
export interface McpCredentialStore {
    get(connectionId: string): Promise<string | null>;
    save(connectionId: string, token: string): Promise<void>;
    delete(connectionId: string): Promise<void>;
}
export interface ConnectionApi {
    list(): Promise<McpConnectionList>;
    create(input: {
        name: string;
        platformId: string;
        mode: 'native' | 'bridge';
        binding: McpBinding;
        scopes: McpScope[];
        agentId?: string;
    }): Promise<McpConnectionIssued>;
    test(connectionId: string, token: string): Promise<McpConnectionTest>;
    reconnect(connectionId: string): Promise<{
        token: string;
        connection: McpConnectionConfig;
    }>;
    revoke(connectionId: string): Promise<void>;
}
interface DesktopBridge {
    getMcpCredential?: (connectionId: string) => Promise<string | null>;
    saveMcpCredential?: (connectionId: string, token: string) => Promise<void>;
    deleteMcpCredential?: (connectionId: string) => Promise<void>;
    appInfo?: () => Promise<{
        secureStorageAvailable?: boolean;
    }>;
}
export interface MountOptions {
    api?: ConnectionApi;
    credentials?: McpCredentialStore;
    desktop?: DesktopBridge | null;
}
interface PageState {
    items: McpConnection[];
    remoteEnabled: boolean;
    secureStorageAvailable: boolean;
    loading: boolean;
    loadError: string;
    actionError: string;
    notice: string;
    busy: string | null;
    pendingRevoke: string | null;
    saved: Record<string, boolean>;
    revealed: string | null;
    credential: {
        id: string;
        token: string;
    } | null;
    testResults: Record<string, McpConnectionTest>;
    form: {
        name: string;
        platformId: string;
        mode: 'native' | 'bridge';
        binding: McpBinding;
        read: boolean;
        write: boolean;
        agentId: string;
    };
}
export declare function createConnectionApi(session: SessionClient): ConnectionApi;
export declare function createDefaultConnectionApi(): ConnectionApi;
export declare function describeError(error: unknown): string;
export declare function renderPage(state: PageState): string;
export declare function mountConnectionSettings(root: HTMLElement, options?: MountOptions): void;
export {};
