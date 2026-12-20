# daxe 桌面壳（Electron）

把 daxe 打包成 Windows 桌面应用：主进程拉起内置 server（随机端口 + 随机 token，并托管 web），窗口加载 `server.baseUrl`（页面与 `/api` 同源），关闭窗口收进托盘，单实例 + `daex://` 深链。

`preload` 会在页面脚本执行前把本次会话 token 写入 `localStorage['daex.token']`（web 的 api client 默认读这个 key），因此写接口鉴权直接生效。

## 目录

| 文件                    | 作用                                                                        |
| ----------------------- | --------------------------------------------------------------------------- |
| `src/main.ts`           | Electron 主进程：启动 server、窗口、托盘、单实例、深链、退出清理            |
| `src/server-process.ts` | 内置 server 子进程：随机端口/token、健康等待、优雅关闭（含 Windows 进程树） |
| `src/window-state.ts`   | 窗口尺寸/位置持久化与多屏校验                                               |
| `src/deeplink.ts`       | `daex://issue/DCL-1` 解析、单实例转发、hash 拼接                            |
| `src/tray.ts`           | 托盘菜单（显示窗口/设置/用量/退出）                                         |
| `src/preload.ts`        | 仅暴露 `daexDesktop` 白名单 API（contextIsolation + sandbox）               |
| `electron-builder.yml`  | NSIS 安装包配置（x64，含 `daex` 协议注册）                                  |
| `scripts/make-icon.mjs` | 从品牌原图 `build/icon.png` 生成多尺寸 Windows 图标 `build/icon.ico`               |

## 开发/构建

```bash
pnpm --filter @daex/server build
pnpm --filter @daex/web build
pnpm --filter @daex/desktop build
pnpm --filter @daex/desktop dev        # 需要 electron 二进制（pnpm rebuild electron）
```

## 打安装包

```bash
pnpm run package        # 等价 node scripts/package.mjs（NSIS，产物 apps/desktop/dist/daxe-<ver>-x64-setup.exe）
pnpm run package -- --dir   # 只产未压缩目录，便于排查
```

脚本会：编译 workspace → 组装 `apps/desktop/stage`（web + server 运行时 via `pnpm deploy`）→ electron-builder → 校验产物存在且 ≥30MB。

## 打包前必读

Windows 下从**非系统盘**（如 D 盘）运行，且用户数据目录含中文字符时，内置 server 会因 `SQLITE_CANTOPEN` 立刻退出，表现为「启动失败 / 内置服务未能启动」。已在 `src/main.ts` 的 `resolveServerNodePath()` 中修复（自动回退到系统盘 Node）。

> **打包/部署前请阅读 [`docs/DAEX_DESKTOP_PACKAGING_NOTES.md`](../docs/DAEX_DESKTOP_PACKAGING_NOTES.md)**：必须从源码构建，禁止复用手工改过的 `dist-fixed` / `app.asar`，并按规定做真机冒烟。

## 验收（需人工/真机）

1. 干净 Windows 用户下双击安装包 → 启动 → 出现窗口，托盘有图标；
2. 关闭窗口 → 窗口消失、托盘仍在、进程仍在；托盘「退出」→ 任务管理器无 `daxe.exe` / `electron.exe` 残留；
3. 任意位置执行 `start daex://issue/DCL-1` → 已运行的实例被唤起并打开该 issue 详情。

> 本仓库 CI/云电脑无显示与桌面会话，且沙箱禁止 app-builder 子进程，安装包与真机验收需在 Windows 桌面上完成（本单已提供脚本与单测，打包未在本机执行成功）。

## MCP 连接设置

侧栏「MCP 连接」进入 `#/settings/connection`，可新建本机/远程连接、查看端点与权限、测试连接、重新授权和撤销。
远程端点由服务端 `DAEX_MCP_PUBLIC_ORIGIN` 生成且强制 HTTPS；远程入口还受 `DAEX_MCP_REMOTE_ENABLED=1` 控制。

MCP 凭据不写入 localStorage。桌面端通过 preload 白名单 IPC 调用 Electron `safeStorage`，密文保存在
`userData/secure-credentials.json`；系统安全存储不可用时拒绝保存，页面会明确提示凭据仅保留在本次内存会话。
浏览器模式没有 OS 安全存储，刷新后可通过「重新授权」换取新凭据。

## 安全要点

- 渲染进程 `nodeIntegration:false` + `contextIsolation:true` + `sandbox:true`；
- 只通过 preload 暴露 `getSession/openExternal/appInfo`，外链仅允许 http/https；
- server 只监听 `127.0.0.1`，每次启动随机端口 + 32 字节随机 token；
- 退出时先停 server 子进程（SIGTERM→3s→强杀进程树），避免残留。
