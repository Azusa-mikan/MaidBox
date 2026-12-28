---
layout: home
hero:
  name: MaidBox
  text: 用 Python 写 TeleBox 插件
  tagline: TeleBox 负责连接与命令路由，插件里只写处理函数。
  actions:
    - theme: brand
      text: 快速开始
      link: /guide/quick-start
    - theme: alt
      text: 工作原理
      link: /guide/concepts
    - theme: alt
      text: 从 PagerMaid-Pyro 迁移
      link: /guide/migrate
features:
  - title: 单文件插件
    details: 把 .py 放进 TeleBox/maidbox_plugins/，用 @command、@listen、@cron 注册命令、监听器和定时任务。
  - title: 自动安装运行时
    details: 放入 maidbox.ts 后发送 .maid install，自动拉取配套的 runtime.pyz 并用 uv 准备 Python 3.13+ 虚拟环境。
  - title: 依赖与类型提示
    details: 文件顶层可调用 pip_install() 安装第三方库；开发端安装 maidbox-stubs 获得类型补全。
  - title: Raw API
    details: SDK 未封装的 Telegram TL 方法可以通过 raw.functions 与 client.invoke() 调用。
---

## 示例

将下面的代码保存为 `TeleBox/maidbox_plugins/hello.py`。发送 `.reload` 注册后，发 `.hello 小明`，这条消息会被编辑为 `你好，小明！`。

```python
from telebox import Message, command


@command("hello")
async def hello(msg: Message):
    await msg.edit(f"你好，{msg.args or '世界'}！")
```

安装步骤见[快速开始](/guide/quick-start)，常见用法见[常用示例](/guide/recipes)。
