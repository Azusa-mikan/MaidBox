# 插件服务与配置

写一个签到命令时，标题和目标次数放在 `config`，用户可以直接改 YAML；每次签到都会变化的计数放在 `storage`，重载后接着用。要导出文件，再把它写到 `data_dir` 下。

## 签到：分开保存配置和计数

把下面的完整插件保存为 `maidbox_plugins/checkin.py`，执行 `.reload`。首次发送 `.checkin` 会看到「签到：1 / 7」。发送 `.checkgoal 10`，再发 `.checkin`，结果变为「签到：2 / 10」。示例共用一个计数，每执行一次就加一。

```python
from pydantic import BaseModel, Field
from telebox import Message, ParseMode, Storage, config, listener


class Settings(BaseModel):
    title: str = "签到"


class Limits(BaseModel):
    goal: int = Field(default=7, ge=1)


@listener("checkin")
async def check_in(store: Storage, msg: Message):
    settings = config.load(Settings)
    limits = config.load(Limits, "limits")
    previous = store.get("count")
    count = previous + 1 if isinstance(previous, int) else 1
    store["count"] = count
    text = f"{settings.title}：{count} / {limits.goal}"
    await msg.edit(text, parse_mode=ParseMode.DISABLED)


@listener("checkgoal", parameters="<目标次数>")
async def set_goal(msg: Message):
    try:
        limits = Limits(goal=int(msg.raw_args))
    except ValueError:
        await msg.edit("目标必须是正整数，例如 10")
        return
    config.save(limits, "limits")
    await msg.edit(f"目标已改为 {limits.goal} 次")
```

首次签到后，打开 `maidbox/data/checkin/config/`。修改 `config.yaml` 中的 `title`，下次签到就能看到新标题；`.checkgoal` 只重写 `limits.yaml`，不会碰标题或计数。

## 按类型注入还是直接导入

只在处理器里用到某项服务，可以把它写进参数列表。比如 `store: Storage` 让 MaidBox 调用 `check_in` 时把本插件的存储传给 `store`。这叫按**类型**注入，参数名和顺序都可以换，也可以写成仅限关键字的参数。

多个函数都要读写计数时，可以直接导入，省去逐层传参。把上例的 `store` 参数去掉，改为 `from telebox import storage`，用 `storage.get("count")` 和 `storage["count"]` 读写的还是同一份数据。

| 需要什么 | 处理器参数示例 | 从 `telebox` 直接导入 |
| --- | --- | --- |
| 读取或编辑触发命令的消息 | `msg: Message` | 只从 `@listener` 回调取得 |
| 给指定聊天发消息、查询旧消息 | `bot: Client` | `client` |
| 保存计数、消息 ID 等数据 | `store: Storage` | `storage` |
| 找到放导出文件的目录 | `folder: pathlib.Path` | `data_dir` |
| 记录插件运行情况 | `log: logging.Logger` | `logger` |
| 请求外部网站或接口 | `session: httpx.AsyncClient` | `http` |

要让 MaidBox 识别这些参数，在模块顶层导入注解里的类型。`Message`、`Client`、`Storage` 都能从 `telebox` 导入。不要用 `*args`、`**kwargs` 接收注入参数；如果参数类型不受支持，又没给默认值，调用时会报 `TypeError`。读写配置和翻译文字时，直接从 `telebox` 导入 `config` 和 `tr`。

`@on_load()`、`@on_unload()` 和 `@cron(...)` 也能注入客户端和服务，但没有 `Message`。[动态任务](/guide/scheduling) 的回调按零参数调用；[插件事件](/guide/plugins) 的订阅函数接收事件参数。这两种回调要用服务时直接导入。

## 读写多份 YAML

用 `config.load` 读文件，用 `config.save` 把改动写回文件。两者都不用 `await`。想把标题和签到目标分开管理，就用 `name` 选文件：不传时读写 `config.yaml`，传 `name="limits"` 则读写 `limits.yaml`。

- **读取时检查类型和取值**：把 Pydantic 模型类传给 `model`。例如 `config.load(Settings)` 返回 `Settings` 实例，可直接读 `settings.title`；`config.load(Limits, "limits")` 还会检查 `goal` 是否至少为 1。
- **只想按键取值**：不传模型，`config.load(name="messages")` 直接返回字典 `dict[str, object]`。第一个位置参数是模型，不能写成 `config.load("messages")`。
- **保存修改**：把要写入的完整内容传给 `value`。可以传模型实例，如 `config.save(limits, "limits")`，也可以传字符串键的映射，如 `config.save({"greeting": "你好"}, name="messages")`。保存成功返回 `None`。

**保存会整体替换指定文件**，不会合并键或保留原注释。只改一项时，先加载要保留的内容，修改后再保存。

`name` 只接受文件名，不接受路径。省略扩展名会补 `.yaml`，所以 `"limits"` 和 `"limits.yaml"` 是同一份，`"limits.yml"` 是另一份。文件名以英文字母或数字开头，之后还可用 `_`、`.` 和 `-`。

### 随插件提供默认模板

若希望新用户从 30 次起步，在首次加载 `limits` 前放好下面的 `limits.yaml`：

```yaml
# 每轮目标次数
goal: 30
```

- 单文件 `maidbox_plugins/checkin.py`：放到 `maidbox_plugins/resources/checkin/limits.yaml`。这里的 `checkin` 取自文件名，不随显式插件 ID 改变。
- 包入口 `maidbox_plugins/checkin/__init__.py`：放到 `maidbox_plugins/checkin/resources/limits.yaml`。包的组织见[包与插件协作](/guide/plugins)。

要调整已经在用的插件，改 `data_dir / "config"` 下的同名文件。`load` 优先读这里，**不会用新模板或模型默认值覆盖已有文件**。

文件不存在时，按下面的次序初始化：

1. 有模板就读取模板；若指定了模型，先校验，再原样复制模板，保留注释。
2. 没模板但有模型，用空字典校验，成功就把模型默认值写入文件。缺少没有默认值的必填字段会校验失败。
3. 两者都没有，返回 `{}`，不创建文件。

想在导入模块时就读到配置，可以在顶层调用 `load`，但默认文件要到插件启用时才会创建。在启用后的回调中首次加载则当场创建。`config.save` 和 `storage` 的写入、删除都要放在有效回调中，不能放在模块顶层。

**加载失败时直接修原文件**，MaidBox 不会重置它。遇到 `ValueError` 先检查 YAML 语法，顶层要写成字符串键的映射，不能是列表；空文件按 `{}` 读。遇到 Pydantic 的 `ValidationError` 则检查报错字段，例如 `goal: 0` 不满足 `ge=1`。保存模型时也会在替换文件前重新校验即将写入的内容。

## 私有存储、共享存储和文件

想让插件下次运行时记得上次的计数，把它存进 `storage`。数据按插件 ID 分开；显式指定的 ID 不变，改入口文件名后仍能读到原数据。

**选谁共用一份计数。** 同一插件的不同命令、不同聊天都能读到 `"count"`。想让每个聊天单独计数，在 `check_in` 里先写 `key = f"count:{msg.chat_id}"`，再把读、写两处的 `"count"` 都换成 `key`。

| 想做什么 | 写法 | 结果 |
| --- | --- | --- |
| 新增或改写一项 | `storage[key] = value` 或 `storage.set(key, value)` | 同一个键只保留新值 |
| 读取一项，允许首次使用时还没存过 | `storage.get(key, default)` | 找不到就返回 `default`，省略时返回 `None` |
| 删除一项，想知道之前有没有 | `storage.delete(key)` | 删除成功返回 `True`，找不到返回 `False` |
| 读取或删除本应存在的一项 | `storage[key]` 或 `del storage[key]` | 找不到就抛 `KeyError` |

用字符串作键。值要能用 JSON 存下来再读回来：`None`、布尔值、整数、有限浮点数、字符串、列表和字符串键的字典。不要存 `Message`、`Path`、`datetime`、`bytes`、`NaN` 或无穷大。取出的列表、字典改完要重新赋值才会保存。

只有打算让其他插件读写时，才用 `storage.shared`。例如，在签到回调中写入 `storage.shared["checkin:count"] = count`，另一个插件就能用 `storage.shared.get("checkin:count", 0)` 读取。约好键名前缀以免互相覆盖，不要放密钥。

想把进度导出成文本文件，就在插件自己的目录 `data_dir` 下选个文件名。它对应 `maidbox/data/<插件 ID>/`。在 `check_in` 中算出 `count` 后加入以下片段：

```python
from telebox import data_dir

reports = data_dir / "reports"
reports.mkdir(parents=True, exist_ok=True)
(reports / "latest.txt").write_text(f"{settings.title}：{count}\n", encoding="utf-8")
```

每次签到都会把最新进度写到 `maidbox/data/checkin/reports/latest.txt`，覆盖上一份报告。要保留多份就换用不同文件名；下载媒体到自己的目录见[实战示例](/guide/recipes)。

## 翻译、变量和回退

只用一种语言时，直接写字符串就够了。要让同一个签到命令显示不同语言，用 `tr` 选一条译文，填入称呼和进度。在放模板的资源目录下新建 `locales/`。单文件示例中的完整路径是 `maidbox_plugins/resources/checkin/locales/zh.yaml` 和同目录的 `en.yaml`。

::: code-group

```yaml [zh.yaml]
checkin:
  done: "{title}：{name} 已完成 {count} / {goal} 次"
```

```yaml [en.yaml]
checkin:
  done: "{title}: {name} has completed {count} / {goal}"
  reset: "{name}, your count has been reset."
```

:::

在文件顶部加 `from telebox import tr`，把 `check_in` 中生成 `text` 的一行替换为下面的调用，保留原来的纯文本编辑。发送 `.checkin 小明` 就能看到带称呼的进度。

```python
text = tr(
    "checkin.done", locale="zh-CN", title=settings.title,
    name=msg.raw_args or "你", count=count, goal=limits.goal,
)
```

`tr(key, *, locale="en", default_locale="en", **variables)` 返回填好变量的字符串：

- **选哪条文字**：`key` 是译文的名字。每份文件先找完整的 `checkin.done`，再按点号到 `checkin` 下找 `done`。
- **优先显示哪种语言**：`locale="zh-CN"` 先找 `zh-CN.yaml`，找不到这条译文就查基础语言 `zh.yaml`。省略 `locale` 时从英文开始找。
- **缺少译文时用哪种语言**：`default_locale` 决定最后查哪份文件，默认查 `en.yaml`。例如 `tr("checkin.reset", locale="zh-CN", name="Alex")` 会返回英文。想最后查中文就改用 `default_locale="zh"`。
- **把值填进译文**：`name="小明"` 等关键字参数就是 `**variables`，名字要与 `{name}` 等占位符对应。译文必须是字符串，漏传变量会抛 `KeyError`。

所有语言都找不到时，`tr` 返回键本身，有变量时仍会替换占位符。例如 `tr("你好，{name}", name="小明")` 返回「你好，小明」。

## 使用内置 HTTP 客户端

要从网站取数据，在回调里调用 `await http.get(url, timeout=10)`。`url` 是请求地址，返回的响应可以用 `.json()` 读成 Python 数据。`from telebox import http` 和注入 `httpx.AsyncClient` 得到本插件内的同一个客户端。它会复用连接，停用或重载时由框架关闭，不要写 `async with http` 或手动 `aclose()`。

把下面的插件保存为 `maidbox_plugins/httpxver.py`，执行 `.reload` 后发送 `.httpxver`。命令通过 [PyPI 的公开接口](https://docs.pypi.org/api/json/) 查询 HTTPX 的发布版本，不需要 API 密钥，也不会安装或更新依赖。

```python
from httpx import HTTPError, TimeoutException
from telebox import Message, ParseMode, http, listener, logger


@listener("httpxver", description="查询 PyPI 上的 HTTPX 版本")
async def httpx_version(msg: Message):
    try:
        response = await http.get("https://pypi.org/pypi/httpx/json", timeout=10)
        response.raise_for_status()
        version = response.json()["info"]["version"]
        if not isinstance(version, str) or not version:
            raise ValueError("缺少版本号")
    except TimeoutException:
        logger.warning("查询 PyPI 超时")
        text = "查询超时，请稍后再试"
    except HTTPError as error:
        logger.warning("查询 PyPI 失败：%s", type(error).__name__)
        text = "查询失败，请检查网络或服务状态"
    except (ValueError, KeyError, TypeError):
        logger.warning("PyPI 响应中没有可用的版本号")
        text = "无法解析版本信息"
    else:
        text = f"PyPI 上的 HTTPX 版本：{version}"
    await msg.edit(text, parse_mode=ParseMode.DISABLED)
```

- **网站迟迟不响应**：用 `timeout` 限制等待时间，单位为秒。`timeout=10` 针对这次 HTTP 请求，不是整个命令的总时限。先捕获 `TimeoutException`，就能给超时单独的提示。
- **网站返回错误页面**：先调用 `raise_for_status()` 检查状态码。非成功响应会和其他请求错误一样进入 `HTTPError` 分支，不会当成 JSON 来读。
- **请求成功但没有版本号**：单独处理 JSON 无法解析、缺字段或类型不对的情况。把 `msg.edit` 放在 `try` 外面，避免把消息编辑失败当成查询失败；用 `ParseMode.DISABLED` 原样显示外部文本。

想给聊天里的人看简短提示，同时把排查线索留在本地，就用 `logger`。它是标准的 `logging.Logger`，在运行 TeleBox 的终端或日志中搜 `maidbox.plugin.<插件 ID>` 就能按插件查找。

用 `logger.info("已载入 %s", filename)` 记录正常步骤，`%s` 会换成后面传入的文件名。遇到可恢复的失败用 `logger.warning(...)`；需要知道异常发生在哪一行，在 `except` 中用 `logger.exception(...)` 记录堆栈。不要记录令牌或带密钥的完整 URL。
