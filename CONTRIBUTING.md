# 构建与发布

安装和使用现成产物不需要 Node.js。只有从源码打包 MaidBox，或自行构建这个文档站时，才需要以下操作。

## 自动发布（GitHub Releases + PyPI）

推送与项目版本（`package.json`、`pyproject.toml`、`telebox/_runtime.py`）匹配的 `v<版本>` 标签后，GitHub Actions（`.github/workflows/release.yml`）会：

1. 从同一份源码构建 `maidbox.ts`、`runtime.pyz` 和 `maidbox-stubs` wheel；
2. 将三份产物上传到 [GitHub Releases](https://github.com/Azusa-mikan/MaidBox/releases)（`maidbox.ts` 内置对应版本的下载地址与 SHA-256）；
3. 通过 Trusted Publishing（OIDC）将 `maidbox-stubs` 发布到 PyPI。

## 本地构建 MaidBox 产物

准备 Linux、Node.js 24、npm、`uv` 和 Python 3.13+。在仓库根目录运行：

```sh
npm ci
npm run build -- --release-base https://127.0.0.1:4443 --python python3.13
```

| `dist/` 里的产物 | 用途 |
| --- | --- |
| `maidbox.ts` | 放进 `TeleBox/plugins/` |
| `runtime.pyz` | 离线复制到 `TeleBox/maidbox/`，或部署到 `--release-base` 对应的 HTTPS 目录 |
| `maidbox_stubs-<版本>-py3-none-any.whl` | 开发环境类型提示包（对应 PyPI `maidbox-stubs`） |

::: info 关于 `--release-base`
`https://127.0.0.1:4443` 适合仅做离线安装，直接拷贝产物即可。如果是自建在线发布源，把 `--release-base` 换成实际 HTTPS 目录地址，构建会把 `/runtime.pyz` 拼到末尾，并将地址与 SHA-256 写入 `maidbox.ts`（产物需自行上传至该地址）。
:::

::: details 何时需要加 `--telebox-root`？
普通打包直接使用仓库里已有的 SDK 与存根。只有修改了 SDK/Raw 生成规则时，才加 `--telebox-root "$TELEBOX_ROOT"` 从装好依赖的 TeleBox 重新生成（当前目标：Teleproto **1.236.0**）。
:::

### 隔离制品检查

把 `TELEBOX_ROOT` 指向一个装好依赖的 TeleBox 根目录，运行：

```sh
npm run check:artifacts -- --telebox-root "$TELEBOX_ROOT" --python python3.13
```

该检查会校验 zipapp 结构、扫描清单、wheel 元数据，并用 TeleBox 加载器加载 `maidbox.ts`（不登录 Telegram）。如果构建时填了正在提供同版 `runtime.pyz` 的 HTTPS 地址，可追加 `--install` 一并验证在线下载与 SHA-256 校验。

## 部署文档站（Cloudflare Pages）

本地命令：
- `npm run docs:dev` — 开发热更新预览
- `npm run docs:build` — 构建静态站到 `.vitepress/dist/`
- `npm run docs:preview` — 预览 `.vitepress/dist/`

::: tip 别混淆两个构建命令
`npm run docs:build` 只构建 VitePress 文档站；`npm run build` 才是打包 `maidbox.ts`、`runtime.pyz` 和 `maidbox-stubs`。
:::

在 [Cloudflare Pages Git 集成](https://developers.cloudflare.com/pages/get-started/git-integration/) 中连接仓库后填写：

| 选项 | 值 |
| --- | --- |
| 根目录 | 留空（仓库根目录） |
| 构建命令 | `npm run docs:build` |
| 输出目录 | `.vitepress/dist` |
| Node.js | 自动读取根目录 `.node-version` |

使用 `*.pages.dev` 根路径或独立域名时，保留 VitePress 默认 `base`。也可以本地构建后用 [Direct Upload](https://developers.cloudflare.com/pages/get-started/direct-upload/) 手动上传 `.vitepress/dist`。
