# MaidBox

MaidBox 让你用 Python 给 [TeleBox 主版](https://github.com/TeleBoxOrg/TeleBox)（Linux、Teleproto）添加命令、自动处理收到的消息。用 `@listener` 指定何时调用你的函数，再按 Pyrogram 的习惯回复或编辑消息。

[在线文档](https://maidbox.azusa-mikan.top/) · [快速开始](guide/quick-start.md) · [插件开发手册](guide/development.md)

## 安装

安装和更新都可以在 Telegram 里完成。用运行 TeleBox 的账号本人发送下面这条命令，下载最新版 `maidbox.ts` 并替换旧文件。改过默认前缀 `.` 时，所有命令都换成你的前缀。

```text
.exec curl -fsSL -o plugins/maidbox.ts https://github.com/Azusa-mikan/MaidBox/releases/latest/download/maidbox.ts
```

没有 `.exec` 或 `curl` 时，从 [GitHub Releases](https://github.com/Azusa-mikan/MaidBox/releases) 手动下载 `maidbox.ts`，放入 `TeleBox/plugins/`。

下载成功后依次发送以下命令，**每条完成后再发下一条**：

1. `.reload` — 让 TeleBox 加载 `maidbox.ts`，识别 `.maid` 管理命令。
2. `.maid install` — 从 PyPI 安装或更新到与 `maidbox.ts` 同版的 `maidbox`。首次安装默认会自动准备 Python 3.13 环境。
3. `.reload` — 重新扫描插件，向 TeleBox 注册命令。
4. `.maid status` — 确认显示 `状态：运行中`，且运行时版本与下载的版本一致。

其他安装方式见[快速开始](guide/quick-start.md#安装-maidbox)。想在写代码时看到方法和参数提示，按[编辑器类型补全](guide/quick-start.md#编辑器类型补全)选择解释器。安装包叫 `maidbox`，导入名是 `telebox`。

## 第一个插件

跟着[快速开始](guide/quick-start.md#第一个插件)写一条把 `.hello 小明` 改成 `你好，小明！` 的命令，或从[消息书签插件](guide/development.md)开始。把 Python 文件放进 `TeleBox/maidbox_plugins/` 后，发送 `.reload` 让 TeleBox 扫描并注册新命令。

## 文档

- **查接口**：[Client 与消息方法](reference/sdk.md) · [类型与枚举](reference/types.md) · [监听器与过滤器](reference/filters.md) · [Raw API](reference/raw-api.md)
- **写插件**：[实战、媒体与会话](guide/recipes.md) · [服务与配置](guide/services.md) · [生命周期与调度](guide/scheduling.md) · [包与插件协作](guide/plugins.md)
- **移植和升级**：[迁移指南](guide/migrate.md) · [Pyrogram 兼容性](reference/coverage.md) · [从 MaidBox 0.3 升级](guide/migrate.md#从-maidbox-0-3-升级)
- **管理插件**：[管理命令速查](guide/troubleshooting.md#管理命令速查) · [排查加载和运行错误](guide/troubleshooting.md)

## 维护者

[工作原理](guide/concepts.md) · [构建与发布](maintainers/build.md) · [能力基线与发布对账](maintainers/coverage.md) · [贡献说明](CONTRIBUTING.md)
