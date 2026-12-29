# 能力基线与发布对账

发布前，把准备发布的这份源码（候选）和事先约定的能力清单（基线）逐项比较。先查接口能不能从 Python 一直调到对应的实现，再由独立审核者核对实际行为和返回结果。SDK 生成器只负责生成契约和代码，不能用生成结果改写审核预期。查单个接口的迁移差异，请用 [Pyrogram 兼容性检索](/reference/coverage)。

## 离线运行

想知道还缺哪些实现或证据，运行第一条命令查看汇总和问题列表。要逐项比较签名、查依赖或填写证据，第二条命令会把完整报告保存到 `/tmp/maidbox-coverage.json`。

在含完整 `tools/coverage/` 的 MaidBox 源码根目录执行，需要本地已有 `uv` 和 Python 3.13。检查器只读源码和基线，不导入 MaidBox、不启动插件、不联网，不需要个人插件、账号凭据或会话。

```sh
uv run --offline --no-project --python 3.13 python -B tools/coverage/check.py
uv run --offline --no-project --python 3.13 python -B tools/coverage/check.py \
  --json > /tmp/maidbox-coverage.json
```

要审核另一个分支的源码，先把完整源码放在单独目录，运行时加 `--root /path/to/candidate`。这只切换待审目录，**仍使用运行检查器这一侧的基线**。不加则审核当前源码。从生成报告到严格复核，保持候选目录、审核工具、基线和可选的 `--teleproto-api` 输入一致。

日常模式即使显示 `BLOCKED` 也可能返回 `0`。发布前须由独立审核者[提供证据](#独立证据)，再执行[严格模式](#严格模式)。现有发布工作流不自动运行这项检查。

## 对账范围

按要核对的问题查 `tools/coverage/` 下的五份资料。下面的数字统计清单中有多少项，不表示已经验证多少项。

- **哪些 Pyrogram 方法要支持？** `matrix.json` 记录分组和原生调用线索，`upstream.json` 保存上游声明。Pyrogram **2.0.106** 的 179 个 `Client` 方法分为 122 个核心、7 个额外要求和 50 个排除项。核心方法的 A 原生、B 组合、C Raw 标记只说明最初考虑的调用方式，不保证当前实现方式或行为相同。
- **哪些对象成员要单独查？** `upstream.json` 还列出 `Message`、`Chat`、`User` 合计 58 个绑定名称（含 2 个别名）、126 个上游字段和属性，另有 58 个过滤器条目及上游错误目录。绑定和字段各有独立排除规则，不要把这些数量加进 `Client` 方法数。
- **哪些差异可以接受？** `policy.json` 规定目标版本、额外接口、返回模型字段、过滤和事件行为、错误、框架与 `decision.01` 至 `decision.33` 的逐项要求。包括显式查询回复、对象引用失效与取消、凭据和 Raw 排除边界、移除旧装饰器，以及 MaidBox 不透明文件 ID 与外部 Pyrogram file ID 的区别。
- **如何复现插件场景？** 按 `samples.json` 中每个用例的断言、依赖和排除理由准备隔离夹具，不运行原个人插件。8 个官方 PGM 插件样本、4 组迁移场景、1 个第三方样本共 13 组，分别含 16、6、3 个待核对用例。第三方 `netease` 样本只检查会话流程、回包分支、目标话题和媒体消息元数据，不访问真实 Bot 或获取歌曲。
- **哪些原生请求开放给插件？** 把 `upstream.json` 的 `raw_requests` 与 `tools/raw.coverage.json` 逐项比较。Teleproto **1.236.0**、Layer **236** 的 909 个原生请求中，当前允许 576 个、排除 333 个。请求数不含输入、输出构造器；允许也不等于已在 Telegram 实测。
- **某项业务有哪条调用路径？** `native-families.json` 按论坛、限时动态、社区、草稿与定时消息、贴纸、翻译、已读等业务分组。查报告里的 `native_business`，可以找到对应高级方法、Raw 路径，或了解为何未开放、缺失、排除或不适用。原生成员名本身不是 MaidBox 的公开接口。

## 从报告定位缺口

1. **判断能不能发布。** `gate_blocked` 为 `true` 表示还有阻塞项。先看 `problems` 列出的全局问题，再用 `summary` 看每种状态各有多少行。它把方法、字段、场景等都算在内，不能当作方法覆盖率。
2. **查某项应该做到什么。** 在 `rows` 中按稳定 ID（如 `Client.get_chat_history`）找到对应记录。`scope` 说明是否必须验证，`requirement` 写明具体要求。
3. **找出问题发生在哪里。** `implementation` 说明静态检查找到了什么，`locations` 给出相关源码位置，`issues` 列出发现的冲突。再看合并了证据和依赖结果的最终状态 `state`。

### 方法、事件和 Raw 分别查哪里

- **有方法名却找不到实现**：从 `telebox/_sdk.py` 的手写方法和继承关系追到 `telebox/_methods.py`，用 `tools/methods.schema.json` 对照 `host/methods.ts`，看请求交给了哪个原生生成函数或显式适配器。遇到重新导出，要追到实际处理函数。`Client.invoke` 另走 `telebox/_raw.py`、`host/api.ts`、`host/codec.ts`；`stop_transmission` 在传输进度回调内本地取消传输，不应有普通宿主分发项。
- **原来的调用写法是否还有效**：比较上游签名 `expected` 和候选签名 `actual`，在 `comparison` 分开看参数顺序和种类、默认值、参数类型、调用方式及返回注解。注解按源码表述比较，等价的不同拼写也可能显示 `differs`。静态签名无法确认返回形状、空值、异常、副作用、分页或取消。
- **订阅了事件却没收到更新**：新消息和编辑消息分别核对。非消息更新从 `@plugins.on('telegram.<事件名>')` 的声明追到宿主订阅，检查宿主筛选并转换了哪些字段、Python 把更新交给了哪个处理器。范围包括 `deleted_messages`、`chat_member_updated`、`chat_join_request`、`user_status`、`poll` 和 `raw_update`。只核对宿主用户账号实际收到的数据，不要求 Bot 专用字段，也不透传原生对象。检查器无法仅凭源码判断的事件和框架行为标为 `review_required`，需复核实际执行结果。
- **Raw 请求或返回类型与上游不符**：从 `raw.inventory` 和 `raw.<请求名>` 查版本、允许或排除的理由、入参类型与可选性、省略字段及理由、返回声明。逐项对照 `tools/raw.coverage.json`、`telebox/_schema.py`、`host/generated.ts`、`telebox/_raw.pyi`，错误映射另查 `telebox/errors.py`。排除的请求不能仍在运行时或存根暴露。

### 判断最终状态

| 审核结果 | `state` | 下一步 |
| --- | --- | --- |
| 缺少实现路径或契约冲突 | `missing` | 先修复 `issues`，不能用 `pass` 证据覆盖。 |
| 当前候选有明确失败的证据 | `failed` | 查 `failed` 列出的是哪一项验证。 |
| 证据不足或依赖未核实 | `unverified` | 按 `unverified` 补证据，或沿 `blocked_by` 先核实依赖。 |
| 静态条件满足，必需证据齐全且依赖已核实 | `verified` | 保留当前候选的独立证据。检查器本身不运行这些用例。 |
| 有明确理由的范围外项目 | `excluded` | 不计作覆盖。 |
| 上游错误类未承诺专用映射 | `unclaimed` | 未知 RPC 错误仍须走通用结构化异常。 |

## 独立证据

1. 要让检查器知道证据对应哪一版代码、哪一项能力，先在最终候选上生成 JSON，记录顶层 `candidate` 摘要和 `rows` 中的稳定 ID。摘要根据指定源码、测试、构建输入、部分文档和审核基线计算，不是 `dist/` 制品的哈希。报告、日志和证据放在源树外；候选改动后重新核对，不要把旧证据换个摘要继续用。
2. 独立审核者运行对应的离线测试或隔离夹具，阅读实际断言和结果。按每行 `evidence_required` 填写，不能用方法名、测试文件存在或整套测试的总结果代替逐项断言。用例和 `decision.*` 各自需要证据，底层依赖已核实仍不够。
3. 只从受控的独立审查渠道接收脱敏证据。检查器核对候选、ID、维度与字段，不验证审核者身份，不读取 `artifact` 指向的日志，也不判断断言是否充分。不要写入原始 Telegram 内容、凭据或会话数据。

### 逐项记录

- **调用后实际发生了什么**（`behavior`）：所有 `required` 项都要记录，包括适用的异常、取消与副作用。
- **调用者拿到了什么**（`result`）：必需的方法、绑定和允许的 Raw 请求还要核对实际返回类型、字段、空值及不同返回分支。
- **原有代码要怎么改**（`compatibility`）：必需方法的签名比较出现 `differs` 时，说明接受哪些差异以及如何迁移，无法接受则记为 `fail`。

把每项能力的证据放在 `entries` 下，用稳定 ID 作键。每条写明谁审核（`reviewer`）、在哪里能查到脱敏结果（`artifact`）、实际验证了什么（`assertion`），这三项都要填非空字符串。审核结论 `verdict` 只能为 `pass` 或 `fail`。下例只记录了行为，不能直接用于放行。

```json
{
  "candidate": "本次报告的 candidate 摘要",
  "entries": {
    "Client.get_chat_history": {
      "behavior": {
        "verdict": "pass",
        "reviewer": "独立审核者标识",
        "artifact": "对应候选的脱敏分页夹具日志及用例编号",
        "assertion": "直接 async for 按需取下一页，提前 break 后没有发出后续请求"
      }
    }
  }
}
```

### 复用同一份夹具结果

同一条断言确实验证了多个目标时，可以把这些目标合并成一个批次，加入顶层 `batches` 数组。每个批次填写三项：

- 要核对哪一方面（`dimension`）：填写 `behavior`、`result` 或 `compatibility`。
- 验证了哪些目标（`targets`）：逐一列出稳定 ID，例如 `["Client.ask", "Client.conversation"]`。
- 共同的审核记录（`evidence`）：使用上例 `behavior` 内的对象结构。

断言不同时要分开写。不能重复提交同一 ID 的同一维度，也不能填未知 ID 或该项未要求的维度。

要区分离线验证、Telegram 实测和 Raw 契约检查，在证据对象内填 `level`。默认 `offline`。只有经授权且实际执行的 Telegram 验证才能写 `live`。`contract` 仅用于成体系的 Raw 契约检查，不适用于高级方法、场景、错误或 `raw.inventory`。

若契约测试遍历了当前候选某组中要求该维度的全部条目，可在批次中用 `raw_group` 代替 `targets`，取值仅限 `raw_request`、`raw_inputs`、`raw_outputs`，且 `evidence.level` 必须为 `contract`。例如审阅 `tests/raw-contract.test.ts` 的跨语言用例时，确认 `MAIDBOX_RAW_PYTHON` 指向安装了目标 wheel 的解释器，相关用例没有被跳过。组证据不能代替任何样本证据。

要判断一行结果能否算作 Telegram 实测，看 `live_verified`。只有整行已核实，且行为证据的验证方式（`behavior_level`）为 `live`、结论为 `pass`，它才为真。契约验证不能写成逐条 Telegram 实测。

## 严格模式

发布前，把独立审核者提交的 JSON 文件路径传给 `--evidence`。加上 `--strict`，只要还有阻塞项，命令就会返回非零退出码。

```sh
uv run --offline --no-project --python 3.13 python -B tools/coverage/check.py \
  --strict --evidence /path/to/coverage-evidence.json
```

按**退出码**决定下一步，而不是看报告文件是否生成：

- **没有阻塞项（`0`）**：只有严格模式下才能这样判断。非严格模式下 `0` 只表示成功生成报告。
- **暂停发布（`1`）**：严格模式发现缺失、失败、未验证、依赖阻塞或结构漂移等问题。证据摘要与候选不符时会忽略该证据并阻塞，不能重用。
- **先修复输入再重跑（`2`）**：输入文件不可读、基线或证据格式错误等。

若同时提供 `--json`，还要检查 `problems` 和 `rows`。完成独立审核后回到[正式发布检查](/maintainers/build#正式发布检查)。

## 升级基线

要查新版 Teleproto 增删了哪些请求、改了哪些字段和返回值，用 `--teleproto-api` 指向新版本本地安装目录的 `tl/generated/api.d.ts`。这只增加一次声明对比，不替换冻结快照或候选白名单：

```sh
uv run --offline --no-project --python 3.13 python -B tools/coverage/check.py \
  --json --teleproto-api /path/to/teleproto/tl/generated/api.d.ts
```

在 `native_changes` 查新增、删除和变更的请求，在 `changed_declarations` 比较字段和返回值前后差异。再对照[生成器的契约报告](/maintainers/build#处理-teleproto-契约变化)，分别处理实现、生成快照和审核基线。

要更新上游快照，先用 `snapshot.py` 把声明提取到临时文件，再用 `diff` 查看它和现有 `upstream.json` 的差异。需要本地完整 Pyrogram 包源码（包括 `methods/`、`types/`、`filters.py` 和 `errors/exceptions/all.py`）及 Teleproto 声明。只有确认了上游版本或兼容范围变更并记录理由，才更新冻结资料。

```sh
uv run --offline --no-project --python 3.13 python -B tools/coverage/snapshot.py \
  --matrix tools/coverage/matrix.json --pyrogram /path/to/pyrogram \
  --teleproto-api /path/to/teleproto/tl/generated/api.d.ts --out /tmp/upstream.json
diff -u tools/coverage/upstream.json /tmp/upstream.json
```

独立审查差异后才替换 `upstream.json`。变更大版本或 API 目标时，一起核对 `snapshot.py`、`check.py` 的计数断言、方法矩阵、版本和 Layer、逐项排除策略、场景依赖与原生业务系列。不要通过重生成预期来消除实现缺口。更新后运行审核工具自身的测试，再生成候选报告并重新收集证据：

```sh
uv run --offline --no-project --python 3.13 python -B -m unittest discover -s tools/coverage
```
