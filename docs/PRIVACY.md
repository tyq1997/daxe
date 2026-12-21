# 隐私政策 / Privacy Policy

**适用产品**：Daxe（多智能体协同工作台）
**最后更新**：2026-12-21
**适用范围**：Daxe 桌面端（Windows）、内置本地服务端、以及配套的远程桥接程序

---

## 一、核心原则：本地优先

Daxe 是一个**本地优先（local-first）**的桌面应用。

**默认情况下，你的数据不会离开你的电脑。** 所有事项、项目、会话记录、记忆数据都保存在本机 SQLite 数据库中，我们没有任何服务器接收这些数据。

## 二、我们收集什么

**我们不收集任何用户数据。**

Daxe 没有内置遥测、埋点、崩溃上报、统计 SDK 或用户行为分析。本项目不含任何第三方追踪代码。

## 三、数据存在哪里

| 数据类型 | 存储位置 |
| --- | --- |
| 事项、项目、里程碑、评论 | 本机 SQLite 数据库 |
| 会话记录与消息历史 | 本机 SQLite 数据库 |
| 智能体与模型配置 | 本机 SQLite 数据库 |
| API Key、账号凭据 | 本机加密凭据文件（系统凭据保护） |
| 上传的附件与知识库文件 | 本机文件目录 |

**以上均不上传到任何服务器。** 卸载程序不会自动删除你的本地数据目录，请自行备份或手动清理。

## 四、程序会主动连接的外部地址

以下连接由程序自身发起，逐项说明：

### 1. 软件自动更新（`www.daxe.online`）

Daxe 会向 `https://www.daxe.online/releases/` 请求版本清单，以检查是否有新版本。

- **传输内容**：仅标准的 HTTP 请求（版本清单、安装包、校验文件），不含任何个人标识、账号、使用记录
- **目的**：检查并下载软件更新
- **能否关闭**：可以，在设置中关闭「自动检查更新」

### 2. 你自行配置的 AI 服务与智能体

Daxe 本身不包含 AI 模型。你在设置中填入的 API 地址、API Key、智能体命令行程序（如 DSH、Codex、Claude Code、Gemini CLI 等）均由**你本人配置并主动触发**。

- **传输内容**：你在该智能体会话中输入的提示词、附件，以及为完成任务而提供的上下文
- **目的**：调用你选择的 AI 服务
- **数据流向**：直接连接**你配置的那个服务商**，不经过 Daxe 的任何服务器
- **能否关闭**：不配置即不连接

**请注意**：这些第三方 AI 服务会按其自身的隐私政策处理你的数据，请查阅对应服务商的条款。

### 3. 远程设备桥接（可选功能）

如果你启用「远程设备」功能，Daxe 会在你指定的远程电脑上运行桥接程序，并在你的电脑与该远程电脑之间建立连接。

- **传输内容**：你在 Daxe 中发起、目标为该远程设备上的智能体的任务与会话内容
- **数据流向**：仅在**你的两台设备之间**流转（局域网直连或经 Daxe 云端中继加密转发）
- **能否关闭**：不启用远程设备即不连接

如启用云端中继，中继仅转发加密数据包，不解析你的会话内容。

### 4. 本地网络监听

Daxe 内置的本地服务端默认监听本机回环地址（`127.0.0.1`），仅用于本程序内部通信，不对外网暴露。

## 五、关于广告

**Daxe 桌面端当前不含广告模块，也不含第三方广告 SDK。** 本项目源码中不存在任何广告投放或广告联盟代码。

如未来版本引入任何形式的内容推广，我们将在：
1. 本隐私政策中明确说明
2. 全球范围内保持「不收集用户数据用于广告定向」
3. 提供关闭选项

## 六、系统更改

Daxe 不会在未告知的情况下修改你的系统配置。涉及系统层面的操作（如注册开机自启、写入计划任务、安装本地组件）均会在安装向导或设置界面中明确呈现，并由你确认。

## 七、卸载

Daxe 提供完整的卸载方式：Windows「设置 → 应用 → 已安装的应用」中卸载，或运行安装目录下的卸载程序。

卸载后，你的本地数据目录会保留（便于重装恢复），如需彻底清除请手动删除。

## 八、儿童隐私

本程序面向开发者与企业用户，不针对未成年人设计，也不会有意收集未成年人的个人信息。

## 九、本政策的变更

本政策如有更新，将同步更新本文件并提交至代码仓库，可通过 Git 历史查看所有变更。

## 十、联系我们

如对本隐私政策有疑问：

- 提交 Issue：https://github.com/tyq1997/daxe/issues
- 项目地址：https://github.com/tyq1997/daxe

---

# Privacy Policy (English)

**Product**: Daxe — a local-first multi-agent workbench
**Last updated**: 2026-12-21
**Scope**: Daxe desktop app (Windows), bundled local server, and remote bridge components

## 1. Local-first by design

Daxe is a **local-first** desktop application. **By default, your data never leaves your computer.** Issues, projects, session history and memory are stored in a local SQLite database. We operate no servers that receive this data.

## 2. What we collect

**We collect no user data.** Daxe contains no telemetry, analytics, crash reporting, or third-party tracking SDKs.

## 3. Where your data lives

| Data | Location |
| --- | --- |
| Issues, projects, milestones, comments | Local SQLite database |
| Session and message history | Local SQLite database |
| Agent and model configuration | Local SQLite database |
| API keys, account credentials | Local encrypted credential store |
| Attachments and knowledge base files | Local files |

None of the above is uploaded anywhere. Uninstalling does not delete your local data directory.

## 4. Outbound connections initiated by the program

### 4.1 Software updates (`www.daxe.online`)

Daxe requests a version manifest from `https://www.daxe.online/releases/` to check for updates. Only standard HTTP requests are made (manifest, installer, checksums). No personal identifiers, accounts or usage records are transmitted. This can be disabled in settings.

### 4.2 AI services and agents you configure yourself

Daxe ships no AI models. The API endpoints, API keys and agent CLI programs you configure are provided and triggered by you. Your prompts and attachments are sent directly to the provider **you** configured — not to any Daxe server. Those providers process your data under their own privacy policies.

### 4.3 Remote device bridge (optional)

If you enable the remote device feature, Daxe runs a bridge on a remote computer you specify and connects your computer to it. Task and session content flows only **between your own devices** (LAN direct, or encrypted relay). Disabled unless you enable remote devices. The cloud relay forwards encrypted packets without parsing session content.

### 4.4 Local network listener

The bundled local server listens on loopback (`127.0.0.1`) for internal communication only and is not exposed externally.

## 5. Advertising

**The Daxe desktop app currently contains no advertising module and no third-party ad SDK.** No ad delivery or ad-network code exists in this repository. If any form of content promotion is introduced in a future release, we will disclose it here, will not collect user data for ad targeting, and will provide an opt-out.

## 6. System changes

Daxe does not silently modify your system configuration. Any system-level action (autostart registration, scheduled tasks, local component installation) is clearly presented in the installer or settings and requires your confirmation.

## 7. Uninstallation

Daxe can be uninstalled via Windows Settings → Apps, or by running the uninstaller in the install directory. Your local data directory is preserved after uninstall for reinstall recovery; delete it manually for a complete removal.

## 8. Children's privacy

This program targets developers and professional users, is not designed for minors, and does not knowingly collect personal information from minors.

## 9. Changes to this policy

Updates will be committed to this repository; all changes are visible in Git history.

## 10. Contact

- Issues: https://github.com/tyq1997/daxe/issues
- Repository: https://github.com/tyq1997/daxe
