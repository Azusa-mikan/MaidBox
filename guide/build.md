# 构建与发布

安装现成产物不需要 Node.js。只有从源码打包 MaidBox，或构建这个文档站时，才需要下面的步骤。

## 下载 Python 运行时

GitHub Actions 在推送和项目版本匹配的 `v<版本>` 标签后，将 `runtime.pyz` 上传到 [GitHub Releases](https://github.com/Azusa-mikan/MaidBox/releases)。Release 只提供 Python 运行时；配套的 `maidbox.ts` 和类型存根用下文的方式构建。

要让 `.maid install` 从 GitHub 下载，构建时将 `--release-base` 设为对应的发布目录，例如 `https://github.com/Azusa-mikan/MaidBox/releases/download/v0.1.0`。

## 构建 MaidBox 产物

准备 Linux、Node.js 24、npm、`uv`、Python 3.13+，以及装好依赖的 TeleBox 主版。MaidBox 0.1.0 的构建目标是 Teleproto **1.236.0**。

在 MaidBox 仓库根目录运行。把 `TELEBOX_ROOT` 换成你的 TeleBox 路径：

```sh
TELEBOX_ROOT="$HOME/TeleBox"
npm ci
npm run build -- --telebox-root "$TELEBOX_ROOT" --release-base https://127.0.0.1:4443 --python python3.13
```

这个回环地址适合**只做离线安装**：直接复制产物，不需要启动 HTTPS 服务，也不执行 `.maid install`。若要发布在线安装包，把 `--release-base` 换成实际的 HTTPS 发布目录，并把配套的 `runtime.pyz` 放到该目录。构建会把 `/runtime.pyz` 拼到地址末尾，将地址和 SHA-256 摘要写进原生插件；不会替你上传文件。

| `dist/` 中的文件 | 用途 |
| --- | --- |
| `maidbox.ts` | 放进 TeleBox 的 `plugins/` |
| `runtime.pyz` | 离线复制到 `maidbox/`，或交给配置好的 HTTPS 发布地址提供 |
| `telebox_stubs-0.1.0-py3-none-any.whl` | 给开发解释器提供类型补全，不是运行时 |

可以在安装前做一次隔离制品检查：

```sh
npm run check:artifacts -- --telebox-root "$TELEBOX_ROOT" --python python3.13
```

检查会扫描 zipapp、验证类型包并用 TeleBox 加载器加载原生插件；不登录 Telegram。通过后，按[快速开始](/guide/quick-start)安装配套文件。

## 部署文档到 Cloudflare Pages

文档站在仓库根目录。本地运行 `npm run docs:dev` 预览，运行 `npm run docs:build` 构建静态站。在 [Cloudflare Pages 的 Git 集成](https://developers.cloudflare.com/pages/get-started/git-integration/)中连接仓库，填写：

| 选项 | 值 |
| --- | --- |
| 根目录 | 仓库根目录，留空即可 |
| 构建命令 | `npm run docs:build` |
| 构建输出目录 | `.vitepress/dist` |
| Node.js | 读取仓库根目录的 `.node-version` |

这里的 `docs:build` 不会生成 `runtime.pyz`；`npm run build` 才是打包 MaidBox。站点使用 `*.pages.dev` 根路径或独立域名时，保留 VitePress 的默认 `base`。

没有远端仓库时，也可在本地构建后用 [Direct Upload](https://developers.cloudflare.com/pages/get-started/direct-upload/) 上传 `.vitepress/dist`。如果打算以后随 Git 推送自动更新，建议一开始就用 Git 集成，避免之后再建一个 Pages 项目。
