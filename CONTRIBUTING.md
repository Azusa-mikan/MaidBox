# 构建与发布

安装和使用现成产物不需要 Node.js。只有从源码打包 MaidBox，或自行构建这个文档站时，才需要以下操作。

## 自动发布（GitHub Releases + PyPI）

在 `0.x` 阶段，修复问题、小功能、新增常量和兼容的 SDK 补充只升补丁号（如 `0.3.0` → `0.3.1`）。重大功能、架构调整或破坏性 API 变更才升次版本号。

首次发布前，在 [PyPI Publishing](https://pypi.org/manage/account/publishing/) 添加 GitHub Pending Publisher：项目 `maidbox`，所有者 `Azusa-mikan`，仓库 `MaidBox`，工作流 `release.yml`，Environment 留空。

推送与 `package.json` 和 `pyproject.toml` 版本匹配的 `v<版本>` 标签后，GitHub Actions（`.github/workflows/release.yml`）会：

1. 构建 `maidbox.ts` 和 `maidbox` wheel，在隔离环境安装 wheel，验证插件扫描和子进程通信；
2. 通过 Trusted Publishing（OIDC）将 `maidbox` 发布到 PyPI；
3. 将宿主插件和同版 wheel 上传到 [GitHub Releases](https://github.com/Azusa-mikan/MaidBox/releases)。

## 本地构建 MaidBox 产物

准备 Linux、Node.js 24、npm、`uv` 和 Python 3.13+。在仓库根目录运行：

```sh
npm ci
npm run build -- --python python3.13
```

| `dist/` 里的产物 | 用途 |
| --- | --- |
| `maidbox.ts` | 放进 `TeleBox/plugins/` |
| `maidbox-<版本>-py3-none-any.whl` | 离线安装到 Python 环境，包含运行时、SDK 和类型存根 |

::: details 何时需要加 `--telebox-root`？
普通打包直接使用仓库里已有的 SDK 与存根。只有修改了 SDK/Raw 生成规则时，才加 `--telebox-root "$TELEBOX_ROOT"` 从装好依赖的 TeleBox 重新生成（当前目标：Teleproto **1.236.0**）。
:::

### 隔离制品检查

把 `TELEBOX_ROOT` 指向一个装好依赖的 TeleBox 根目录，运行：

```sh
npm run check:artifacts -- --telebox-root "$TELEBOX_ROOT" --python python3.13
```

该检查在临时虚拟环境中验证 wheel 内容、SDK 导入和扫描清单，再用 TeleBox 加载器加载 `maidbox.ts`，从本地 wheel 验证卸载、重装及命令注册，无需登录 Telegram。

## 部署文档站（Cloudflare Pages）

本地命令：
- `npm run docs:dev` — 开发热更新预览
- `npm run docs:build` — 构建静态站到 `.vitepress/dist/`
- `npm run docs:preview` — 预览 `.vitepress/dist/`

::: tip 别混淆两个构建命令
`npm run docs:build` 只构建 VitePress 文档站；`npm run build` 才会打包 `maidbox.ts` 和 `maidbox` wheel。
:::

在 [Cloudflare Pages Git 集成](https://developers.cloudflare.com/pages/get-started/git-integration/) 中连接仓库后填写：

| 选项 | 值 |
| --- | --- |
| 根目录 | 留空（仓库根目录） |
| 构建命令 | `npm run docs:build` |
| 输出目录 | `.vitepress/dist` |
| Node.js | 自动读取根目录 `.node-version` |

使用 `*.pages.dev` 根路径或独立域名时，保留 VitePress 默认 `base`。也可以本地构建后用 [Direct Upload](https://developers.cloudflare.com/pages/get-started/direct-upload/) 手动上传 `.vitepress/dist`。
