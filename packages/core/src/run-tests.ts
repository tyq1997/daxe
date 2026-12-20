/**
 * 测试入口：把各测试文件集中注册到一个进程里执行。
 *
 * 为什么不用 `node --test src`：那会为每个文件 spawn 子进程，
 * 在本项目的云电脑/沙箱环境里 spawn 被拒（EPERM）。集中 import 不 spawn，
 * 行为等价（node:test 在进程内跑，失败会以非 0 退出）。
 */
import './index.test.ts';
import './agent/openclaw-platform.test.ts';
import './domain/issue-state.test.ts';
import './domain/issue-template.test.ts';
import './domain/schema.test.ts';
import './domain/account-relay.test.ts';
import './agent/coze.test.ts';
import './agent/dsh-cli.test.ts';
import './agent/runtime-access.test.ts';
import './agent/faults.test.ts';
