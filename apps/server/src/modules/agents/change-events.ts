/**
 * TAN-11183：智能体注册表变更通知。
 *
 * 桌面云接入管理器订阅这里，在新增/修改/启停/删除智能体后防抖地
 * 重新同步云端清单并热更新云桥，而不是等 30 秒心跳或重启桌面。
 */

export type AgentChangeListener = (agentId: string) => void;

const listeners = new Set<AgentChangeListener>();

export function subscribeAgentChanges(listener: AgentChangeListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function notifyAgentChanged(agentId: string): void {
  for (const listener of listeners) {
    try {
      listener(agentId);
    } catch {
      // 云接入失败不能影响本地智能体 CRUD。
    }
  }
}
