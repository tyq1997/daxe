/** Daex 协议层：跨端共享的类型与常量（无运行时依赖）。 */

export const PROTOCOL_VERSION = '0.1.0';

export interface HealthResponse {
  ok: boolean;
  service: string;
  version: string;
}

export interface AgentDescriptor {
  id: string;
  name: string;
  capabilities: string[];
}

export type TaskStatus = 'pending' | 'running' | 'succeeded' | 'failed';

export interface TaskSummary {
  id: string;
  title: string;
  status: TaskStatus;
  assignedAgentId?: string;
}

export * from './run-events.ts';
export * from './model-proxy.ts';
