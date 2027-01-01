# Windows x64 统一查看器验收记录

基线 `845f587`，`tag1` 保持在 `324cf74`。不保存测试账号、媒体路径、帧或个人日志。

## 已验证

- 独立窗口右栏版：原生与自动回退分别通过 40 个 WebView2 合成素材检查点（包含下述 36 项）。验证右栏占满窗口高度、与舞台边缘相接，收起后舞台占满窗口、视频元素不重建且时间继续推进；用顶栏、右栏按钮和 E 键收放；自动隐藏控制栏时右栏仍可见。验证收藏切换、播放模式、倍速、单画质菜单、方向变换、从右栏选图与缩放、当前项高亮、返回视频及回主窗口。`check-video`、`check-native-buffer`、`check-playback-signal` 本轮重跑通过。未使用真实账号或执行真实下载。
- 真实 Tauri / WebView2，30 秒 VP8 合成片。正常 libmpv 与无效 DLL 自动回退各通过 36 个检查点。工具栏验证：普通、380px 窄窗和全屏下，旋转、镜像、画质、倍速和模式与播放键同排，位于进度条下方；单画质只有一个已选项，菜单打开超过 2.8 秒仍可用，选择后继续播放。真实鼠标事件覆盖静止后首击唤醒、再击暂停、暂停超过 3 秒常显、移动 1px 后立即点击仅唤醒、全屏移动唤醒后超过 300ms 点击正常暂停。独立窗口也验证了底栏单画质、自动隐藏及两次点击。Chrome 另验证多画质自动选源和暂停切换到 720p 后按原位置恢复。新增方向验证：播放中左转、右转与水平镜像组合，暂停时旋转不改进度，横竖适配后的画面边界与变换矩阵，迷你还原、全屏、换项重置以及独立窗口镜像后回主窗口。比较加载前后可见窗口句柄，检查合成画面两种颜色、播放时钟、无双播、暂停/恢复、拖动、J/L、音量/静音、2 倍速、迷你、还原、双向混排、图片缩放、全屏定位、Ctrl 翻项、快速切换、主动分离、分离后翻图、回主窗口、自然结束和关闭。图片 A 用模拟的冷缓存 JPEG 请求，B 为内联图片。测试发现并修正了全屏列表遮挡右上角按钮的问题。
- 三份已下载的个人 MP4，各自在临时配置中以固定测试句柄读取副本，遮挡画面、静音、不截图。跳转到 360 秒附近后，5 秒采样内画布写入速率分别为 17.8、30.0、29.9 次/秒。低帧率样本原始帧率约 17.84 FPS。仅证明相应区间绘帧和时钟推进，不代表插帧、每帧间隔恒定或主观无卡顿。未下载的另两项未测试。
- 测试句柄仅在 debug + `unified-e2e` + 显式隔离目录 + `TGD_UNIFIED_E2E=1` 下启用，不代表真实账号授权。另跑 WebView2 真实临时回执/目录播放租约测试（1 项）、Rust 媒体授权测试（6 项）、分块与会话测试（25 项）、libmpv 有界读取与实际 DLL 定位/暂停/片尾测试（2 项）。未连接个人 Telegram 会话，未验证真实在线播放。
- Chrome 模拟 IPC：`check-video`（含首图、双向预取、零额外流和下载、回退、清晰度、队列、五种模式、历史重载）、`check-native-buffer`、`check-playback-signal`、`check-local-media`、`check-cover-store`、`check-photo-policy`、`check-browse-warm` 通过。播放信号测试一次 StrictMode 挂载超时，单独重跑通过。
- 生产 `npm run build` 通过，dist 未发现 `unifiedSeed`、`unifiedFixture`、`unified-e2e`。四个 mpv IPC 与 Rust 注册一致。全仓 `node scripts/check-desktop.mjs` 仍在基线已有的 `DiscoveryActivity.tsx` 直接 invoke 检查处失败，未豁免其他模块。

## 复现（仓库根目录，Git Bash，Windows、WebView2、Node 22、Chrome 或 Edge）

```sh
pwsh -NoProfile -File scripts/prepare-mpv.ps1
npx vite build --mode unified-e2e
cargo build --locked --features custom-protocol,unified-e2e --target-dir target/unified-e2e --bin tg-downloader
exe=target/unified-e2e/debug/tg-downloader.exe
cp target/mpv/libmpv-2.dll target/unified-e2e/debug/
node scripts/unified-e2e.mjs --exe "$exe"
# 只在新建的临时目录模拟 DLL 不可用；debug 在 DLL 缺失时会查找开发目录。
bad=$(mktemp -d); cp "$exe" "$bad/"; touch "$bad/libmpv-2.dll"
node scripts/unified-e2e.mjs --exe "$bad/tg-downloader.exe" --fallback
# 可选：--sample 指定获准使用的长 MP4；不要把实际文件名写进仓库。
node scripts/unified-e2e.mjs --exe "$exe" --sample "$TGD_MPV_SAMPLE"
cargo test --locked --bin tg-downloader mpv:: -- --include-ignored
cargo test --locked --lib media::video::
cargo test --locked --lib links::browse::
cargo test --locked --features custom-protocol --lib media::video::tests::webview::playback -- --ignored
# 最后必须重建普通前端，不打包测试页。
npm run build
cargo build --release --locked --features custom-protocol --target-dir target/unified-build --bin tg-downloader
node scripts/build-engine.mjs --release
node scripts/probe-engine.mjs target/engine/release/tdl-rust.exe
```

渲染采用 libmpv 0.42.0 软件输出、二进制 IPC、Canvas，非 GPU 零拷贝。单个待取帧，按窗口等比例缩放，每边最多 1920 像素。高分辨率/高刷新率素材的性能不由这三份样本保证。浏览远程视频时优先保障当前流，暂停、查看图片或本地视频就绪后才预取邻项封面。

## 交付验收

`target/TGDownloader-Unified/` 按 `src-tauri/release.conf.json` 的资源布局组装。旧的 release 引擎返回 `missing_capability`，已按锁定源码重新构建并替换交付目录内的引擎。`node scripts/probe-engine.mjs target/TGDownloader-Unified/tdl-rust.exe` 通过 IPC 2 创建/复用及 IPC 1 拒绝，离线流量为零。Release 主程序使用全新 `TGD_PROFILE_DIR`、仅 System32 的 PATH 实测：窗口可见且响应，关闭后收起到托盘，二次启动进程退出码 0 且唤醒原窗口。测试脚本最后只终止自己启动的隔离进程，未操作日常客户端。正式包启动验证与上面的测试版播放验证分开进行。

本轮底栏及沉浸播放版单独交付到 `target/TGDownloader-Toolbar/`，未替换 Unified。正式版通过离线引擎 0.7.0 握手、隔离启动、窗口响应、托盘和单实例唤醒检查。`target/TGDownloader-Toolbar.zip` 为 72,398,252 字节，10 个文件的清单、ZIP 完整性及主程序与 Release 产物逐字节一致性检查通过。本轮播放回归使用合成素材，个人样本数据沿用前一轮。

独立窗口右栏版交付到 `target/TGDownloader-Sidebar/`。正式构建包含独立播放页且排除了测试入口；离线 IPC、隔离启动、窗口响应、托盘和单实例唤醒通过。`target/TGDownloader-Sidebar.zip` 共 10 个文件，72,413,538 字节，完整性及主程序与 Release 产物一致性校验通过。
## 自适应缓存验收

- 在线缓存策略回放通过：连续两次严重断流升档、单次断流不升档、本地/暂停/拖动/片尾排除、码率与实际读取速度判断、倍速、估计过期、稳定播放降档、独立窗口转移、跳过本次额外等待和超时复位。
- 主窗口视频 E2E 通过：弱网升档、额外缓冲提示、`立即播放`、不暂停/不重开流、流释放；原有视频、队列并行、暂停恢复、切换和 WebView 回退通过。
- 独立窗口原生缓冲 E2E 通过：继承缓存档位、传递网速、恢复门槛、跳过等待和自适应状态回传。
- Rust 播放压力测试 6 项通过，保留 3 秒稳定释放、5 秒心跳过期和旧会话保护；TypeScript/JS 语法、Vite 构建和生产 dist 隔离检查通过。
- 真实 `libmpv-2.dll` 合成受控供给对比：低档 3 次中断、累计等待约 6.752 秒、最长连续约 5.545 秒；增强 level 2 为 1 次中断、累计等待约 12.474 秒、最长连续约 10.412 秒。该测试证明相对趋势，不代表真实 Telegram 网络的绝对性能。
- 独立发布目录 `target/TGDownloader-Adaptive/` 已通过引擎 IPC、隔离启动、窗口响应、托盘、单实例唤醒和 ZIP 10 文件完整性校验。未覆盖真实 Telegram 144989 在线主观观看；卡片预览 fixture 仍有既有 React `useSyncExternalStore` 挂载错误。
