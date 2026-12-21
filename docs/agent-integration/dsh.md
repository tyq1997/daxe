# 1 · DSH（DeepSeek Harness）接入

DSH 是本地无头 CLI。真实的 0.2.2-rc.5 契约（TAN-11036 实测）是
`dsh [--patch <file>] --profile headless --json [--session-id <id>] [--permission-mode <preset>] [-]`，
任务正文通过 stdin（`单独 -`）传入；没有 `--cwd`/`--resume`/`--prompt`。
完整核对、原生 MCP patch 与验收证据见 [dsh-platform.md](dsh-platform.md)。

## 安装与探测

DSH 官方 npm 包为 **`@deepseek-ai/dsh`**（bin: `dsh`）：

```bash
node --version                     # ≥ 22
npm install -g @deepseek-ai/dsh@0.2.2-rc.5
dsh --version                      # 健康检查
```

> 建 Agent 向导（TAN-9895 / TAN-10075）的“安装助手”生成的就是上面这条真实安装命令，
> 健康检查执行 `dsh --version`；本机探测走 `POST /api/agents/detect`，真实执行
> `dsh --version`，返回 `ok / missing / logged-out / error / timeout`。

```ts
import { DshAdapter } from '@daex/adapters';

const adapter = new DshAdapter({ cwd: process.cwd() });
console.log(await adapter.detect()); // true
```

可执行文件不在 PATH 时：

```bash
DAEX_DSH_BIN=/opt/dsh/bin/dsh pnpm dev
# 或 new DshAdapter({ bin: '/opt/dsh/bin/dsh' })
```

## 桌面原会话双向同步

DSH 桌面端和 Daxe 需要使用同一个 `DSH_HOME`。在 `<DSH_HOME>/profiles/desktop/cordis.patch.yml` 加入下列条目，使用仓库中的 [桥接插件](../../packages/adapters/dsh-desktop-bridge.mjs) 的绝对文件 URL，并把连接描述文件放在实际 `DSH_HOME` 根目录。

```yaml
- insert:
    - id: daxe-desktop-bridge
      name: 'file:///C:/path/to/daex/packages/adapters/dsh-desktop-bridge.mjs'
      config:
        descriptorPath: 'C:/path/to/.dsh/daxe-desktop-bridge.json'
```

插件已在 DSH Desktop 0.2.2-rc.5 上验证热加载。打开原会话后，Daxe 显示「正在同步 DSH 原会话」即可发送文字。消息沿用 DSH 桌面原会话的模型和权限，繁忙时加入原会话的队列。连接描述文件由插件生成并包含本机访问凭据，应留在用户配置目录。

## 远程设备（无公网入向）

远程设备另装本仓库的 `daex-device`（设备身份 + 出站隧道）；它与 DSH 安装相互独立：

```bash
git clone --depth 1 https://gitee.com/Tanyongquan/daex.git ~/.daex/daex
cd ~/.daex/daex && corepack enable && pnpm install --frozen-lockfile
pnpm --filter @daex/device-agent build
node packages/device-agent/dist/cli.js login --server https://www.daxe.online --code <配对码> --name <设备名>
node packages/device-agent/dist/cli.js doctor --json   # 设备侧 Agent 健康检查
node packages/device-agent/dist/cli.js tunnel          # 建立出站 WSS（心跳/自动重连）
```

`login` 会生成 **ed25519 密钥对**，把 `publicKey` 随配对码上传（服务端 `PairSchema` 要求），
私钥与 device token 写入 `~/.daex/device.json`（600）。

远程设备上的 Agent 探测走隧道：服务端 `GET /api/devices/:id/agents?refresh=1` 向设备发送
`probe.request`，设备执行本机探测后回 `probe.result`；设备离线/超时返回 409，**不会**回退到
服务端本机的探测结果。

## 运行一轮

（同上）