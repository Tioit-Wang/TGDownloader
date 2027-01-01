# TG Downloader · 四套 React 组件库对比

这是独立的 Vite 项目，不载入 Tauri、用户配置、真实媒体或下载引擎。从仓库根目录运行：

```sh
npm --prefix demos ci
npm --prefix demos run dev
```

打开终端打印的本机地址。生产预览使用 `npm --prefix demos run build` 和 `npm --prefix demos run preview`。

- 顶部切换 Semi Design、Arco Design、Ant Design 6、Mantine。下拉框可选另一库并排查看，窄窗口自动上下排列。每个库在单独的 iframe 中加载，隔离全局样式。
- `?lib=semi&vs=antd` 指定对比组合；`?demo=arco` 等直接打开单个样板（库名为 `semi`、`arco`、`antd`、`mantine`）。
- 同一标签页共享筛选、网格/列表、选择和队列状态，点击“重置”恢复初始样本。搜索“海岸”或“雪线”对照中英文及长标题。切换深色检查选中、暂停、完成等状态。
- 预览为静态封面详情；网络速度和进度是固定模拟值，入队、暂停和继续只改变当前标签页的示例数据，不会真实下载。12 张封面来自 [Unsplash](https://unsplash.com/license)，源地址为 `https://images.unsplash.com/photo-<文件名去掉 .jpg>`，文件保存在 `public/covers`，演示不依赖外部图片服务。
