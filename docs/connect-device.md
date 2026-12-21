# 连接设备与安装 DSH（TAN-9895 / M8-4）

本文对应「新建 Agent 向导」：本机/远程设备 → 已有/新建 → 类型 → 探测 → 保存。DSH 安装助手会按平台生成命令，复制到目标设备执行即可。

## 1. 向导路径

| 步骤 | 说明 |
| --- | --- |
| 运行位置 | 本机（Daex server 所在机器）或其他设备（已通过 R1 隧道注册） |
| 设备 | 选择在线设备；离线设备会标注「离线」 |
| 来源 | 已有（只登记已安装的 Agent）/ 新建（安装并注册） |
| 类型 | DSH / Codex / Claude / Gemini / 扣子 Coze（API）/ WorkBuddy |
| 探测 | 本机或远程设备并发探测，5s 超时；未安装/未登录/超时都有状态 |
| 保存 | 调 `POST /api/agents` 创建；扣子需 token + botId |

## 2. DSH 安装命令（由安装助手生成）

### Windows（PowerShell）

```powershell
node --version
npm install -g @daex/dsh
dsh login --server 'https://www.daxe.online' --name '我的设备'
dsh doctor --json
```

### Linux / macOS（bash）

```bash
node --version
npm install -g @daex/dsh
dsh login --server 'https://www.daxe.online' --name '我的设备'
dsh doctor --json
```

要求 Node.js ≥ 22。`dsh doctor --json` 返回 `{"ok":true,"version":"...","agents":[...]}` 即健康。

## 3. 失败与回滚

- 安装失败：确认 npm 源可达；Windows 以管理员重开 PowerShell；Linux/macOS 可用 `npm config set prefix ~/.local` 后重试。
- 回滚：
  - Windows：`npm uninstall -g @daex/dsh`，删除 `%USERPROFILE%\.dsh`；
  - Linux/macOS：`npm uninstall -g @daex/dsh`，删除 `$HOME/.dsh`。
- 回滚后在向导中重试「探测 → 新建」，不会产生重复 Agent（同名会被服务端拒绝）。

> 当前向导仅开放「本机」：远程设备探测依赖 R2 隧道（TAN-9893 返工中），协议打通前不展示远程选项；扣子 Coze 也暂不开放（token 必须走密钥保险库）。

## 4. 远程设备（SSH/手动，暂未开放）

1. 在目标设备安装并登录 DSH（同上命令）；
2. 确认设备已在 Daex「设备」中注册并在线（隧道由 device-agent 维持）；
3. 回到向导选择该设备，点「探测设备上的 Agent」，选择 DSH 保存。

无 SSH 时：把生成命令发给设备使用者手动执行，或在设备上运行 `dsh login --server ... --name ...` 后等待心跳。

## 5. 扣子 Coze（API 型）

在向导类型选「扣子 Coze（API）」，填入：

- **Token**：Coze 个人访问令牌（只写不显示，服务端加密存储）；
- **Bot ID**：目标 Bot 的 id。

保存后由服务端用 token 调 Coze API 校验连通性；失败会在向导内提示，不会落库半成品。

## 6. 验收口径

1. 干净 Windows：复制 PowerShell 命令执行 → `dsh doctor --json` 返回 `ok:true`；
2. 向导从「本机/远程 → 新建 → DSH」走到保存，Agent 列表出现且状态 connected；
3. 安装失败执行回滚命令后，可重新安装并通过健康检查。