# Code signing policy

Daxe 的 Windows 发布包由 [SignPath.io](https://about.signpath.io) 提供免费代码签名，证书由 [SignPath Foundation](https://signpath.org) 签发。

- 项目主页：https://github.com/tyq1997/daxe
- 下载页：https://www.daxe.online
- 本项目注册的签名策略：`release-signing`

## 关于签名

签名后的 Windows 安装包由 `daxe-<版本>-x64-setup.exe` 命名，发布在 https://www.daxe.online/releases/。

签名表示该二进制文件是由本仓库源码经自动化构建生成的，构建脚本与 CI 配置同样受版本控制。

## 团队角色与成员

本项目为个人维护的开源项目，以下三个角色目前均由项目 owner 承担：

| 角色 | 职责 | 成员 |
| --- | --- | --- |
| **Committers / Reviewers** | 提交与审查代码改动；来自非提交者（如 Pull Request）的每一处改动都必须由团队成员审查 | [tyq1997](https://github.com/tyq1997) |
| **Approvers** | 对每一次签名请求进行批准，判断该版本是否可以被签名 | [tyq1997](https://github.com/tyq1997) |

## 安全要求

- 所有团队成员对 **SignPath** 与 **源代码仓库（GitHub）** 均启用多因素身份验证（MFA）。
- 只有从本仓库源码自动构建的产物才会被签名。
- 每次发布都需要 Approver 手动批准后才会签名。
- 签名的二进制文件强制设置并校验文件元数据（文件属性中的产品名 `daxe`、产品版本与本次发布版本一致）。

## 构建来源

发布包由 GitHub Actions 从本仓库的 tag 构建，构建来源可验证。任何受版本控制的构建脚本、打包配置与 CI 工作流改动，都会在代码审查中被重点关注。

## 隐私

关于本程序如何处理数据，请见 [隐私政策](./PRIVACY.md)。

## 联系方式

如认为某个由 SignPath Foundation 证书签名的文件违反了上述策略，请联系项目维护者，或直接向 [support@signpath.io](mailto:support@signpath.io) 报告。

---

# Code signing policy (English)

Daxe's Windows release packages are signed with a free code signing certificate provided by [SignPath.io](https://about.signpath.io) and issued by [SignPath Foundation](https://signpath.org).

- Repository: https://github.com/tyq1997/daxe
- Download page: https://www.daxe.online
- Signing policy slug: `release-signing`

## Team roles and members

This is a personally maintained open source project. All three roles are currently held by the project owner:

| Role | Responsibility | Member |
| --- | --- | --- |
| **Committers / Reviewers** | Commit and review changes; every change proposed by a non-committer (e.g. a pull request) must be reviewed by a team member | [tyq1997](https://github.com/tyq1997) |
| **Approvers** | Approve each signing request and decide whether a release may be code signed | [tyq1997](https://github.com/tyq1997) |

## Security requirements

- All team members use multi-factor authentication (MFA) for both SignPath and the source code repository (GitHub).
- Only artifacts built automatically from this repository's source code are signed.
- Every release requires manual approval by an Approver before signing.
- Signed binaries have enforced file metadata (product name `daxe`, product version matching the release).

## Build provenance

Release packages are built by GitHub Actions from tags in this repository, so build provenance is verifiable. Changes to build scripts, packaging configuration and CI workflows are version controlled and receive extra attention during review.

## Privacy

See [Privacy Policy](./PRIVACY.md) for how this program handles data.

## Contact

If you believe a file signed with a SignPath Foundation certificate violates this policy, please contact the maintainer, or report it to [support@signpath.io](mailto:support@signpath.io).
