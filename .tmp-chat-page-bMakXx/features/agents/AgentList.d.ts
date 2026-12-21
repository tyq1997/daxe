/**
 * `/agents` 卡片墙（TAN-9849）。
 *
 * - 注册表 CRUD：新建/编辑/克隆/删除（删除二次确认）；
 * - 实时状态：`useAgentStatus`（HTTP + SSE），显示状态灯、并发占用、队列、当前 issue、心跳；
 * - 详情抽屉：最近运行、成功率、平均耗时、日志入口、启停与紧急停止；
 * - 空态引导（安装命令 + 文档链接）。
 */
export declare function AgentList(): JSX.Element;
