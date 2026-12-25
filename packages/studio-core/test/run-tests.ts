/**
 * 测试入口：将所有单测集中到同一进程内运行，避免沙箱环境 spawn 子进程受限（EPERM）。
 */
import './project-config.test.ts';
import './adapter-bridge.test.ts';
import './templates-registry.test.ts';
