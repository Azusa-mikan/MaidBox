# 参与 MaidBox 开发

修改 TeleBox 宿主看 `host/`，修改 Python 运行时或 SDK 看 `telebox/`。排查启动、重载和对象失效问题，先读[工作原理](guide/concepts.md)。构建脚本、生成器和独立的能力核对清单在 `tools/`，测试和配套数据在 `tests/`。请使用 [MaidBox 仓库](https://github.com/Azusa-mikan/MaidBox)目标分支的完整源码。

只安装正式版不必构建。按[快速开始](guide/quick-start.md#安装-maidbox)从 GitHub Releases 下载 `maidbox.ts` 放入 `TeleBox/plugins/`，由账号本人依次执行 `.reload`、`.maid install`、`.reload`。宿主会从 PyPI 安装同版 `maidbox`。

## 本地构建 MaidBox 产物

要把当前代码打包成一对可安装的宿主和 Python wheel，在 Linux 上准备 Node.js 24、npm、`uv` 和 Python 3.13+，在仓库根目录执行：

```sh
npm ci
npm run build -- --python python3.13
```

本地开发或离线部署时，配套使用 `dist/` 里同次构建的宿主和 wheel。普通构建不重新生成 SDK；改动接口或升级上游时见[构建与发布](maintainers/build.md)。

### 隔离制品检查

要确认打包没有漏文件、wheel 能安装、TeleBox 能加载宿主，按[隔离制品检查](maintainers/build.md#隔离制品检查)在临时环境里验证。需要一份已安装依赖的 TeleBox 源码。

## 自动发布（GitHub Releases + PyPI）

推送版本标签会启动[发布工作流](.github/workflows/release.yml)，将 wheel 发布到 PyPI，再把宿主和 wheel 上传到 GitHub Releases。工作流不执行严格对账，推送前先完成[独立对账](maintainers/coverage.md)和[正式发布检查](maintainers/build.md#正式发布检查)。

## 部署文档站（Cloudflare Pages）

边改边预览用 `npm run docs:dev`，生成可部署的静态站点用 `npm run docs:build`。部署参数和上传方式见[文档站部署](maintainers/build.md#文档站部署)。
