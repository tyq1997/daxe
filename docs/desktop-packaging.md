# Windows 桌面打包

在仓库根目录安装依赖后运行：

```powershell
pnpm install --frozen-lockfile
pnpm --filter @daex/desktop package
```

安装包生成在 `apps/desktop/dist/daxe-<版本>-x64-setup.exe`。打包配置使用仓库已安装的 Electron 发行文件（`apps/desktop/electron-builder.yml` 中的 `electronDist`），不需要 electron-builder 再次下载同一运行时。

## DSH 安装器约束

**Daxe 安装包不得内置或复制 DSH 安装器。** 后续版本均遵守此约束：不要将 `dsh-installer.exe` 加入 `extraResources`、安装包资源或其他随 Daxe 分发的目录。需要 DSH 的用户应独立获取和安装 DSH。
