# 构建与发布

安装或更新 MaidBox 正式版不需要构建。优先按[快速开始](/guide/quick-start#安装-maidbox)在 Telegram 内用 `.exec curl` 直装。不能直装时，再从 [GitHub Releases](https://github.com/Azusa-mikan/MaidBox/releases) 手动下载 `maidbox.ts` 放入 `TeleBox/plugins/`。

要验证本地修改或自行准备离线制品，做本地构建。改了接口定义或升级了上游，先[重新生成 SDK](#重新生成-sdk)。只改文档则看[文档站部署](#文档站部署)。

宿主和 SDK 在独立开发分支上更新，完成[独立对账](/maintainers/coverage)后统一发布。以下命令都在目标分支的完整源码根目录执行。要复现生成过程，除了 `host/` 和 `telebox/`，还需要同一提交的 `tools/`、测试、锁文件和文档。

## 本地构建 MaidBox 产物

下面两条命令先安装构建依赖，再把 TeleBox 宿主和同版 Python 运行时打包到 `dist/`。准备 Linux、Node.js 24（见 `.node-version`）、npm、`uv` 和 Python 3.13+。安装现成制品不需要在 MaidBox 仓库配置 Node.js 构建环境。

```sh
npm ci
npm run build -- --python python3.13
```

要指定打包时使用的解释器，把 `--python` 后的 `python3.13` 换成对应的可执行文件。`tools/build.mjs` 默认直接使用仓库已提交的生成文件，不重新生成 SDK。

- **让 TeleBox 加载宿主**：把 `dist/maidbox.ts` 放入 `TeleBox/plugins/`。这是 esbuild 打包 `host/maidbox.ts` 的结果，`@utils/*` 和 `teleproto` 由 TeleBox 提供。
- **给 Python 安装运行时和 SDK**：使用 `dist/maidbox-<版本>-py3-none-any.whl`。`uv` 在临时源码目录构建这个包，包含 `.pyi` 和 `py.typed` 类型提示。安装包名为 `maidbox`，导入名为 `telebox`。离线安装还要备齐运行依赖及传递依赖的 wheel，或预装这些依赖。

重新构建时，脚本把旧宿主和符合命名规则的 MaidBox wheel 移到 `build/previous-*/`。若 `dist/` 混有其他 wheel，先移走再构建；脚本不会代为删除。

本地开发或离线部署时，配套使用同一次构建的两个文件。把 wheel 安装到 TeleBox 选用的 Python 环境后执行 `.reload`。验证尚未发布的修改时，不要用 `.maid install` 代替本地 wheel 安装。

## 重新生成 SDK

修改接口定义、核对生成文件或升级上游时，给构建命令加 `--telebox-root`。脚本会根据 TeleBox 实际安装的 Teleproto 声明，同时更新 Python 的调用接口、类型提示和宿主的处理代码，再打包两端。

把 `TELEBOX_ROOT` 指向已安装依赖的 [TeleBox 主版](https://github.com/TeleBoxOrg/TeleBox)源码根目录，**不是** MaidBox 目录。当前生成目标是 Teleproto **1.236.0**、Layer **236**，使用本仓库锁定的 TypeScript **6.0.3**。

```sh
export TELEBOX_ROOT=/path/to/TeleBox
npm run build -- --telebox-root "$TELEBOX_ROOT" --python python3.13
```

`tools/build.mjs` 按以下顺序直接改写源码树中的生成文件。需要调整结果时改生成输入，不要手改输出；提交时两者一起审查。

1. **让两端接受相同的 Raw 请求，并把 RPC 错误映射成 Python 异常。** `tools/generate.mjs` 读取 Teleproto 的声明、TL schema 和错误定义，结合 `tools/sdk.schema.json`、`tools/raw-policy.mjs` 校验请求和字段规则，生成 `host/generated.ts`、`telebox/_schema.py`。它把数据交给 `tools/generate-stubs.py` 生成 `telebox/_raw.pyi` 和 `telebox/errors.py`。
2. **把高级方法和对象绑定方法接到宿主的处理代码。** `tools/generate-methods.mjs` 读取 `tools/methods.schema.json`。`tools/methods-native.mjs` 分析原生声明和适配器依赖，`tools/methods-render.mjs` 生成 `telebox/_methods.py` 和 `host/methods.ts`。手写方法和继承关系另查 `telebox/_sdk.py`。
3. **让编辑器识别从 `telebox` 直接导入的名称。** `tools/generate-public.py` 从 `telebox/__init__.py` 和 `telebox/enums.py` 提取公开导入，生成 `telebox/__init__.pyi`。只改顶层导出时可单独执行 `python3.13 tools/generate-public.py`。

### 刷新 Pyrogram 模型

要按 Pyrogram 的声明重新生成对象字段、枚举和类型导出，把 Pyrogram **2.0.106** 的本地包目录（含 `__init__.py`、`enums/`、`types/`）传给模型脚本。普通打包和上述 SDK 生成都不需要安装 Pyrogram。

```sh
uv run --no-project --python 3.13 tools/generate-models.py /path/to/pyrogram
```

脚本读取源码声明，写入 `telebox/enums.py`、`telebox/_model_records.py` 和 `telebox/types.py`。随后重新生成 SDK，让顶层存根和 wheel 一起更新。模型输出不能替代独立的[上游快照](/maintainers/coverage#升级基线)。

### 处理 Teleproto 契约变化

生成器报告接口变动时，用 `--report` 比较本地 Teleproto 和仓库保存的声明。命令会打印 JSON，列出哪些请求、输入、输出、错误和声明有增删改，不会改写快照：

```sh
node tools/generate.mjs "$TELEBOX_ROOT" --report
```

- 确认是否装对版本：比较实际版本和 Layer（`version`）与仓库要求（`pinned`）。
- 查某条请求具体改了什么：看 `requestChanges` 里的变更前后内容；声明不匹配的细节看 `incompatible`。
- 查请求为什么没开放：`denied` 列出原本选中但现在无法开放的请求，`unreviewed` 列出还没审查的新请求，`uncovered` 给出全部排除理由。生成报告并不等于接受差异。

升级时一起检查两个 schema 的版本、Layer、请求清单、字段与返回分支、敏感数据排除规则、宿主适配器、错误映射、类型存根和迁移说明。高级方法的声明、重载或适配器依赖变化另由方法生成器报出；`--report` 不替代这一步。再用独立审核工具[比较本地声明](/maintainers/coverage#升级基线)。

确认差异、更新相关输入后，**只执行需要刷新快照的命令**：

```sh
MAIDBOX_PYTHON=python3.13 node tools/generate.mjs "$TELEBOX_ROOT" --accept
node tools/generate-methods.mjs --update-signatures "$TELEBOX_ROOT" python3.13
```

更新 Raw 规则和声明快照用第一条（`--accept`），写入 `tools/teleproto.signatures.json` 和 `tools/raw.coverage.json`。更新高级方法的签名快照用第二条（`--update-signatures`），写入 `tools/methods.signatures.json`。两条命令还会各自重写对应的生成文件。检查差异后再跑一次不带接受选项的完整 SDK 生成和打包。独立审核基线 `tools/coverage/` 不随这些命令更新。

## 隔离制品检查

要确认新环境能安装这个 wheel、TeleBox 能加载这个宿主并调用 Python 插件，先构建产物，再运行下面的检查。按上文设置 `TELEBOX_ROOT`，确保 `dist/` 中只有一个目标 wheel，且脚本文件只有 `maidbox.ts`：

```sh
npm run check:artifacts -- --telebox-root "$TELEBOX_ROOT" --python python3.13
```

`tools/check-artifacts.mjs` 在临时目录分两步检查：

1. `tools/check-artifacts.py` 核对版本、依赖声明、文件内容、存根和 `RECORD`。先给临时虚拟环境安装真实依赖，再禁用索引，从本地 wheel 安装、卸载并重装 `maidbox`，检查公开导入和静态扫描。
2. `tools/check-plugin.cjs` 使用 TeleBox 加载器启动子进程，检查管理命令、单插件启停和重载。`tools/check-business.py` 与 `tools/check-telegram.cjs` 用本地数据验证编辑、用户查询、历史分页、Raw、会话早回复和后台任务，不连接 Telegram。

要让准备依赖这一步也不联网，将 `UV_FIND_LINKS` 指向含全部运行依赖和传递依赖的本地 wheel 目录，设置 `UV_OFFLINE=1` 后再运行同一检查。默认准备运行依赖时可能联网。

## 正式发布检查

1. **确定版本。** `0.x` 阶段的修复、小功能、新增常量和兼容的 SDK 补充升补丁号（如 `0.3.0` → `0.3.1`）；重大功能、架构调整或破坏性 API 变更升次版本号。同步 `package.json`、`package-lock.json`（顶层和根包）及 `pyproject.toml`，核对[升级说明](/guide/migrate#从-maidbox-0-3-升级)。
2. **正式发布时同步切换安装说明。** 逐一核对 `README.md`、文档首页 `index.md`、`guide/quick-start.md`、`guide/troubleshooting.md`、开发手册、编辑器安装说明和 `.github/workflows/release.yml` 的发布说明。安装和更新都必须保留 Telegram 内直装为首选，手动下载只作备选。直装命令保留 `-fsSL`，避免把下载进度显示为错误：

   ```text
   .exec curl -fsSL -o plugins/maidbox.ts https://github.com/Azusa-mikan/MaidBox/releases/latest/download/maidbox.ts
   ```

   确认下载成功后，账号本人依次发送 `.reload`、`.maid install`、`.reload`，等每条完成再发下一条。宿主从 PyPI 安装同版 `maidbox`。示例用默认前缀 `.`，改过前缀请替换。

   移除开发版限定措辞，源码构建和本地 wheel 只作开发或离线备选。编辑器使用同版 `maidbox`，移除旧 `maidbox-stubs`。
3. **确保审核的是准备发布的那一版。** 完成生成差异审查、制品检查和文档构建，在最终候选上做[严格对账](/maintainers/coverage)。`README.md` 也影响 wheel 元数据和候选摘要，修改后要重新构建并核对证据。现有发布工作流不执行严格对账，不能靠推送标签来补做。
4. **授权 GitHub 工作流向 PyPI 发布 wheel。** 首次发布前在 [PyPI Publishing](https://pypi.org/manage/account/publishing/) 添加 GitHub Pending Publisher：项目 `maidbox`，所有者 `Azusa-mikan`，仓库 `MaidBox`，工作流 `release.yml`，Environment 留空。

### 自动发布（GitHub Releases + PyPI）

显式推送 `v<版本>` 标签才启动 `.github/workflows/release.yml`。触发条件是 `v*`，工作流再校验标签是否与 Python 包版本一致，构建脚本检查其余版本文件。普通分支推送不会发版。

工作流使用已提交的生成产物构建，执行 `tools/check-artifacts.py`，再在隔离环境运行 `tests/test_runtime.py`；不等于完整的本地 `npm run check:artifacts`。随后通过 Trusted Publishing（OIDC）把 wheel 发布到 PyPI，再将 `maidbox.ts` 和同版 wheel 上传到 GitHub Releases。发布后分别核对 PyPI 版本、Release 附件和安装说明。

## 文档站部署

在仓库根目录完成 `npm ci` 后，按任务选择命令：

- 边改边看效果：`npm run docs:dev` 启动 VitePress 热更新预览。
- 生成可部署的静态文件：`npm run docs:build` 把文档站构建到 `.vitepress/dist/`，不打包宿主和 wheel。
- 本地查看构建后的站点：`npm run docs:preview` 预览 `.vitepress/dist/`。

使用 [Cloudflare Pages Git 集成](https://developers.cloudflare.com/pages/get-started/git-integration/) 时，连接仓库并选定要部署的分支，根目录留空，构建命令填写 `npm run docs:build`，输出目录填写 `.vitepress/dist`，Node.js 版本由根目录 `.node-version` 指定。也可本地构建后通过 [Direct Upload](https://developers.cloudflare.com/pages/get-started/direct-upload/) 上传 `.vitepress/dist`。在 `*.pages.dev` 根路径或独立域名部署时保留 VitePress 默认 `base`。
