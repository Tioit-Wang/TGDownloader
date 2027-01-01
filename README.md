# TG Downloader · Telegram 媒体下载系统

[![Desktop CI](https://github.com/Tioit-Wang/TGDownloader/actions/workflows/desktop.yml/badge.svg?branch=main)](https://github.com/Tioit-Wang/TGDownloader/actions/workflows/desktop.yml)

面向 Windows、macOS 和 Linux 的 Telegram 群组与频道媒体下载工具。在工作台浏览、筛选和播放，选中需要的内容即可下载到本地媒体库。也可以粘贴消息链接，或订阅群组更新。

**桌面端负责完整操作；Web 端只看下载速度和已下载的媒体。** 不需要另行部署网站或 Python 后台。本项目是非官方客户端，与 Telegram 无隶属关系。

[首次使用与排错](docs/FIRST-RUN.md) · [安全与隐私](SECURITY.md) · [开源许可](LICENSE)

> 当前为开发版。Windows x64 是最早的验证平台；macOS 与 Linux 处于适配阶段。CI 检查不等于真机登录、播放或安装验收。仓库不提供登录凭据或私人媒体。

## 界面预览

以下截图来自实际界面，使用虚构的群组、文件和模拟传输数据。标有 **NSFW 18+** 的视频使用合成马赛克封面，不含原始视频画面，也不代表软件会自动识别或打码。

**桌面工作台** · 在左侧选择群组，按类型、画质和观看状态筛选媒体。视频卡片显示时长、大小和可用版本数。

![桌面工作台：四列群组媒体网格，含打码的 NSFW 视频示例和风景插画](docs/screenshots/workspace.png)

| 下载中心 · 并发进度与状态筛选 | 只读 Web · 实时速度与媒体库 |
| --- | --- |
| [![桌面端以卡片展示两项并行下载的进度、速度和剩余时间](docs/screenshots/queue.png)](docs/screenshots/queue.png) | [![深色 Web 界面显示速度曲线和按群组归类的本地媒体](docs/screenshots/web.png)](docs/screenshots/web.png) |

## 能做什么

| 场景 | 操作 |
| --- | --- |
| 找到想保存的内容 | 选择媒体目录后自动加载群组与频道。按类型和条件筛选，切换每行 3–8 项或列表，滚动加载更多，利用本机缓存再次浏览。 |
| 跨群搜索 | 选择主导航「搜索」，按消息说明或附件名检索已跟踪群组的本地缓存。关键词不上传，封面按需加载。点击视频直接播放，点击图片查看大图，不自动下载。「定位原群」会滚动到对应消息的具体附件并短暂高亮。 |
| 先看再下 | 无需先下载完整文件即可按需播放支持的视频。可调整浮动播放器大小、切换可用画质、收藏资源，或从观看历史继续查找。预览也会消耗流量。 |
| 批量保存 | 在群组媒体中多选或粘贴多条消息链接。通过格式、大小和保存模板控制下载内容及分类目录。 |
| 管理下载 | 下载中心支持卡片和列表视图、状态筛选、搜索、多选、暂停、重试和取消。取消后从列表移除；仅删除记录和删除本地文件分开确认。 |
| 跟踪更新 | 已授权的订阅按规则自动下载。 |
| 查看本地文件 | 媒体库可查看全部或按来源群组浏览。可选 Web 服务通过一次性配对码访问，不提供下载控制或账号管理。 |
| 手机辅助操作 | 可选私人 Bot 仅面向已登录账号的私聊。无需使用时保持关闭。 |

### 画质与下载策略

- **选源**：仅当 Telegram 提供多个版本时才能选择。按视频短边匹配目标分辨率；没有对应档位时，先找最接近的较低档，仍没有才用最近的较高档。不会在本地转码生成不存在的画质。
- **播放和下载偏好分开**：播放器手选画质在本次软件运行期间有效，从播放器下载沿用所选版本；其他入口仍按「设置 → 下载规则」处理。
- **并发和限速**：「设置 → 传输与额度」可设每批 1–4 个文件、1–8 个引擎连接。所有下载共享总限速，默认 10 MB/s，可自定义或选择「不限制」。预览另有共享预算。取消字节限速不会取消平台等待、时段、日/月额度或磁盘空间保护。
- **本地整理**：例如 `{group}/{type}/{month}/{file}` 会按群组、类型和 UTC 年月分类。任务记录、下载回执和文件并非同一对象；删除本地文件前请核对来源并备份。

## 平台与下载

| 平台 | 架构 | 打包格式 |
| --- | --- | --- |
| Windows | x64 | NSIS 安装程序 `.exe` |
| macOS | Apple Silicon、Intel | 分别构建 arm64、x64 的 `.dmg` |
| Linux | x64，Ubuntu 24.04 构建环境 | Debian 软件包 `.deb` |

正式发布请查看 [Releases](https://github.com/Tioit-Wang/TGDownloader/releases)。未发布时可从源码构建。维护者可在 [Desktop CI](https://github.com/Tioit-Wang/TGDownloader/actions/workflows/desktop.yml) 手动试打包；测试产物不是正式签名版本。详见[构建与发布流程](docs/RELEASING.md)。

## 从源码启动

各平台均需要 Git、`tar`、Node.js 22.12+、npm、Rust stable 和 CMake。首次构建需要联网下载依赖及固定版本的上游源码。

- **Windows**：Rust MSVC、Visual Studio C++ 构建工具、Windows SDK 和 WebView2 Runtime。
- **macOS**：安装 Xcode Command Line Tools，使用与本机架构一致的 Node.js 和 Rust。
- **Linux**：安装 WebKitGTK 4.1、GTK、OpenSSL 等开发包，Ubuntu 安装命令见[构建指南](docs/RELEASING.md)。

在仓库根目录执行：

```powershell
npm ci
node scripts/build-engine.mjs
npm run tauri dev
```

第二步会校验 [tmd-grammers v0.7.0](https://github.com/tangyoha/tmd-grammers/tree/v0.7.0) 和 grammers 子模块的提交，在临时副本中应用 `engine/` 扩展并运行引擎测试。调试引擎位于 `target/engine/debug/`，名称为 `tdl-rust`（Windows 为 `tdl-rust.exe`）。更新引擎扩展后需要重跑这一步。`npm run dev` 单独运行时只是前端开发预览，不是桌面程序或配对后的只读 Web 服务。

### 第一次保存

1. 启动本机免认证 SOCKS5 代理（默认 `127.0.0.1:7890`，可改端口），在登录页测试连接。使用[自己的 Telegram 应用凭据](https://my.telegram.org/apps)，在桌面端扫码或通过手机号授权。
2. 核对账号，选择独立的可写媒体目录。除待下载内容外，磁盘还需预留 **50 GB**。
3. 在「工作台 → 群组媒体」选择项目，或在「下载中心 → 消息链接」粘贴链接并预览。相册会自动展开，默认选中符合下载规则的所有图片和视频。
4. 确认文件和目录后点击「开始下载」。下载中心自动更新进度，完成后可在媒体库查看。
5. 如要在浏览器查看，进入「设置 → 扩展 → Web 访问」，启动服务后按提示配对。默认使用本机地址；局域网访问需要受信任的 HTTPS 证书。

遇到代理、空间、文件占用、平台等待或注销问题，见[首次使用与排错](docs/FIRST-RUN.md)。

## 开发与验证

```powershell
npm run build
cargo fmt --all -- --check
cargo test --locked --lib --test queue_crash --test isolation
npm run desktop:check
```

`desktop:check` 构建内嵌前端资源的调试程序，不生成安装包。请勿把单独的桌面可执行文件当作便携版。部分测试需要独立的浏览器、引擎或 Windows 环境；真实账号与网络测试另行进行。

| 目录 | 职责 |
| --- | --- |
| `src/`、`public/` | React 19、TypeScript、Vite，桌面工作台、播放器和只读 Web 界面 |
| `src-tauri/` | Tauri 2、Rust，账号会话、SQLite、队列调度、引擎通信与 Web 服务 |
| `engine/` | Telegram 引擎扩展，处理媒体版本、封面、分段读取与限速 |
| `scripts/` | 引擎构建、离线检查、测试夹具与打包辅助工具 |

## 使用边界与许可

请遵守 [Telegram API 条款](https://core.telegram.org/api/terms)、群组规则和当地法律，只处理有权访问和保存的内容。缓存、预览或收藏不授予额外权限。不要在 Issue、截图或提交中包含密钥、二维码、会话、真实聊天链接或私人文件。详见[安全与隐私](SECURITY.md)。

本项目原创部分采用 [MIT 许可](LICENSE)。产品设计参考 [Telegram Media Downloader](https://github.com/tangyoha/telegram_media_downloader/tree/v3.0.2)。上游代码与第三方依赖保留各自许可，见[引擎许可](licenses/tmd-grammers/)和[第三方声明](licenses/THIRD-PARTY.txt)。声明中标为 `REVIEW` 的项目仍需在二进制再分发前复核。
