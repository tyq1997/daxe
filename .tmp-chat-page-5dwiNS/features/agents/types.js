/**
 * 智能体注册表：前端共享类型（与 apps/server/src/modules/agents/schemas.ts 对齐）。
 *
 * 只放类型，不放运行时逻辑；页面/表单用它约束 API 响应，避免字段漂移。
 */
/** 健康状态 → 中文标签/颜色提示，列表页直接用。 */
export const AGENT_HEALTH_LABELS = {
    connected: '已连接',
    unauthenticated: '未登录',
    missing: '未安装',
    error: '异常',
    unknown: '未探测',
};
//# sourceMappingURL=types.js.map