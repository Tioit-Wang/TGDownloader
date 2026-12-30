# 桌面构建与发布

[Desktop CI 工作流](../.github/workflows/desktop.yml) 使用原生 GitHub 托管运行器，分别构建主程序和随包的下载引擎。不能把 Windows 的引擎复制到其他系统，也不能只打包 Web 页面。

## Windows 原生播放（x64）

开发机首次使用或手工构建 Windows 发布包前，运行 `pwsh -NoProfile -File scripts/prepare-mpv.ps1`。脚本验证 [mpv 0.42.0 官方 LGPL 构建](https://github.com/mpv-player/mpv/releases/tag/v0.42.0) 的 SHA-256，将 DLL 和许可证解压到 `target/mpv/`；可传 `-Archive` 指定离线包。发布工作流使用 `src-tauri/release.conf.json` 将动态库和许可证随包安装。未准备运行库时仍可用原 WebView 播放器。

设置 `TGD_MPV_SAMPLE` 为获准使用的测试视频路径，可选 `TGD_MPV_START` 为开始秒数，执行 `cargo test --locked --bin tg-downloader mpv:: -- --include-ignored`。测试无声，不开 mpv 窗口，检查内存画面、定位、暂停和片尾。测试片从起点起需至少三秒。真实 WebView2 合成、混合列表与回退验收见 [统一查看器测试记录](unified-player/RESULTS.md)。

## 怎么触发

| 操作 | 执行内容 | 产物 |
| --- | --- | --- |
| 提交 PR、推送 `main` | 检查版本、前端、Rust 测试、桌面链接、引擎测试与离线 IPC | 日志，不创建 Release |
| Actions → Desktop CI → Run workflow | 选 `main`，勾选 `package` 进行全平台试打包；取消勾选则只运行检查 | 安装包和各自的 `.sha256`，保留 7 天，不创建 Release |
| 推送新标签 `vX.Y.Z` | 检查标签、版本和 `main` 历史，所有平台成功后汇总并复核 SHA-256 | **GitHub Release 草稿**，需维护者人工审核后公开 |

在仓库的 [Actions 页面](https://github.com/Tioit-Wang/TGDownloader/actions/workflows/desktop.yml) 选择一次运行，在 **Artifacts** 下载对应的构建产物。也可在克隆后的仓库运行 `gh workflow run desktop.yml --ref main -f package=true`。公开仓库的 Actions 日志及测试产物不应视为私有。

| 运行器 | 安装包后缀 | 验证范围 |
| --- | --- | --- |
| Windows 2025 x64 | `windows-x64.exe` | NSIS 输入、AMD64 主程序与引擎、许可和隔离 IPC |
| Ubuntu 24.04 x64 | `linux-x64.deb` | 解包，检查架构、可执行位、引擎内容、资源及 IPC |
| macOS 15 Apple Silicon | `macos-arm64.dmg` | 只读挂载，检查 app 内主程序与引擎架构、资源及 IPC |
| macOS 15 Intel | `macos-x64.dmg` | 同上，检查 Intel 架构 |

不使用真实账号测试。引擎由 `scripts/build-engine.mjs` 在临时目录构建，校验上游 v0.7.0 及子模块的固定提交；`scripts/probe-engine.mjs` 在临时空目录验证首次创建、复用和协议不兼容拒绝。Windows 使用资源映射，Unix 使用 Tauri `externalBin`，引擎安装在主程序旁。Linux 仅以 Ubuntu 24.04 x64 为打包基线，不保证所有发行版兼容。

## 本地开发

基础工具见 [README](../README.md)。Ubuntu 24.04 先安装：

```bash
sudo apt-get update
sudo apt-get install -y build-essential cmake git pkg-config libssl-dev libwebkit2gtk-4.1-dev \
  libayatana-appindicator3-dev librsvg2-dev libxdo-dev patchelf xdg-utils
```

然后在仓库根目录运行：

```bash
npm ci
node scripts/check-version.mjs
npm run build
cargo fmt --all -- --check
cargo test --locked --lib --test isolation --test queue_crash
cargo test --locked --features custom-protocol --bin tg-downloader
node scripts/build-engine.mjs
npm run tauri dev
```

如需本地复现安装包，请使用干净的临时克隆，按工作流中 `desktop` 的原生矩阵和 Bash 步骤执行。`scripts/notices.mjs` 按主机目标生成第三方清单，会覆盖该副本的 `licenses/THIRD-PARTY.txt`。不要将本机配置、构建目录、真实会话、签名私钥或任意额外文件作为产物上传。

## 发布检查单

1. 同步 `package.json`、`package-lock.json`、`src-tauri/Cargo.toml`、`Cargo.lock`、`src-tauri/tauri.conf.json` 的版本。运行 `node scripts/check-version.mjs`，将变更合入 `main`。
2. 对目标提交先手动试打包，核对四种产物并进行安装、启动、授权、下载、视频、退出、升级和卸载测试。macOS 和 Linux 的媒体编码、系统播放器、托盘行为可能不同。
3. 建议为 `v*` 配置仓库标签保护规则，限制创建、修改与删除权限。确认本地 HEAD 指向已验证的提交，再用下列命令创建新标签（不要重复使用旧标签）：

   ```bash
   tag="v$(node scripts/check-version.mjs)"
   git tag -a "$tag" -m "TG Downloader $tag"
   git push origin "refs/tags/$tag"
   ```

4. 在 Releases 检查草稿的四个安装包、提交、更新说明及 `SHA256SUMS`。在同一目录下载所有附件后，Linux 用 `sha256sum -c SHA256SUMS`，macOS 用 `shasum -a 256 -c SHA256SUMS`，Windows 用 `Get-FileHash -Algorithm SHA256` 核对对应文件。
5. 当前未配置 Windows 发行证书、Apple Developer ID 或公证。校验值不能替代签名。复核各平台第三方清单中的 `REVIEW`、原生组件和再分发义务；签名或重打包后须重新生成并核对校验值。验收通过才点击 **Publish release**。

普通作业只读；仅标签发布作业获得仓库写权限，不检出或运行项目源码。无需个人访问令牌、Telegram API Hash、Bot Token 或其他账号数据。失败时查看对应平台第一个失败步骤；若是网络等瞬时故障，可重新运行失败的作业。已有草稿不会被自动覆盖，需人工检查现有附件。

参考：[Tauri 官方发布示例](https://github.com/tauri-apps/tauri-action/tree/dev/examples)、[上游引擎 CI](https://github.com/tangyoha/tmd-grammers/blob/v0.7.0/.github/workflows/ci.yml)。
