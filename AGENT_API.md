# 收藏口袋本地接口接入说明

本文供本机脚本和 AI Agent 接入收藏口袋。日常界面操作另见[使用教程](使用教程.md)。接口只监听 `127.0.0.1`，不要转发到局域网或公网。

## 一、先确认连接的是哪一个实例

调用接口前，先读取对应环境的 `endpoint.json` 和同目录的权限票据。写入使用 `api-ingest.json`，读取使用 `api-read.json`。请求 `GET /api/health` 时也要携带本次操作对应的票据，再对照 `envMode`、`isolated`、`instanceId` 和 `dataDir`。登记、票据或健康检查不一致时停止，不能猜端口。

| 环境 | `endpoint.json` 的默认位置 | 数据位置 | 用途 |
| --- | --- | --- | --- |
| 正式版 | `data/endpoint.json` | `data/` | 日常真实记录 |
| 开发版 | `runtime/dev-data/endpoint.json` | `runtime/dev-data/` | 手动开发和功能调试 |
| 自动测试 | 本轮测试数据目录中的 `endpoint.json` | 系统临时目录下独立的 `pocket-test-data-*` | 自动化测试 |

正式版使用 `17890` 至 `17910`，隔离环境使用 `17990` 至 `18000`。程序会优先尝试范围内已保存的端口，占用时另选。下面的路径接在登记的 `url` 后面。

权限票据由当前应用进程签发，重启后会更换。不要复制到其他目录、写进日志、命令行、Git 或聊天记录。HTTP 调用须包含：

```http
Authorization: Bearer <票据中的 token>
X-Pocket-Client: <票据中的 clientId>
```

只允许 `http://127.0.0.1:端口`。客户端禁止代理和重定向，网页来源请求会被拒绝。票据只授权读取或投递，修改、删除、清理、主动总结和同步默认关闭。

```http
GET /api/health
```

匿名响应只给出服务名、端口、环境与保护状态。带投递票据可核对进程、实例和数据目录。带读取票据还可查看任务数量和 AI 状态。`protection.readOnly` 为 `true` 时，暂停所有写操作并保留现场。

## 二、推荐使用现有推送脚本

项目根目录的 `agent-push-demo.py` 已封装地址选择和实例核验。

- 未设环境变量覆盖地址或目标时，直接运行 `python agent-push-demo.py` 只连接 `runtime/dev-data/endpoint.json` 登记的开发隔离版，不会自动改投正式版。
- 命令行的 `--expected-env` 支持值为 `development` 和 `test`。测试环境必须同时传入 `--url` 和 `--expected-instance-id`。调用两个推送函数时对应使用 `require_isolated=True`、`expected_env="test"`、`base_url` 和 `expected_instance_id`。已知数据目录时再补充 `--expected-data-dir` 或 `expected_data_dir`。
- 其他脚本导入 `push_tasks()`、`push_codex_raw_output()` 或 `fetch_notes_for_review()` 时，默认 `require_isolated=False`，只读取正式版登记及对应票据。正式登记不存在时会停止，不再回退到固定端口。仅在明确要操作真实记录时使用这个默认值。
- 示例脚本会拒绝把测试数据推送到恢复演练环境 `drill`。

要试下面的例子，先在 `app/` 运行 `npm run dev`，认准“开发隔离版”。在项目根目录运行这段 Python。首次运行会新增样例，相同内容重复投递会被去重。

```python
import importlib.util
from pathlib import Path

script = Path("agent-push-demo.py").resolve()
spec = importlib.util.spec_from_file_location("pocket_agent_demo", script)
pocket = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pocket)

result = pocket.push_tasks(
    [{
        "title": "验证作者搜索",
        "category": "功能测试",
        "author": "@本地隔离测试",
        "summary": "只写入开发隔离版",
    }],
    require_isolated=True,
    expected_env="development",
)

assert result["ok"] is True
assert result["ingestedCount"] + result["duplicateCount"] == 1
assert result["items"][0]["status"] in ("added", "duplicate")
```

## 三、任务接口

### 查询任务

```http
GET /api/tasks
GET /api/tasks?status=pending
GET /api/tasks?status=done
GET /api/tasks?hasNote=true
GET /api/tasks?status=pending&overdueOnly=true
GET /api/tasks?q=关键词
Authorization: Bearer <api-read.json 中的 token>
X-Pocket-Client: <api-read.json 中的 clientId>
```

查询参数可以组合。`q` 会搜索标题、分类、摘要、要点、个人笔记和作者。匹配条数看返回的 `tasks` 数组长度。`total`、`remaining`、`doneCount` 和 `overdueCount` 统计的是整个任务库。个人记录的正文在 `note.text`，未记录时 `note` 可能为空。

### 新增任务与查重

```http
POST /api/tasks
Content-Type: application/json
Authorization: Bearer <api-ingest.json 中的 token>
X-Pocket-Client: <api-ingest.json 中的 clientId>

{
  "source": "my-local-agent",
  "tasks": [
    {
      "title": "讲清一次项目经历",
      "category": "面试表达",
      "author": "@职场表达课",
      "summarize": false,
      "summary": "先交代目标，再讲关键取舍，最后说明结果。",
      "points": ["业务背景", "判断依据", "量化结果"]
    }
  ]
}
```

上例直接保存写好的内容。视频任务可补充 `videoUrl` 和 `duration`。要请求总结，可把任务换成 `{"videoInput":"实际分享口令或链接","summarize":true}`。外部投递禁止传本地文件路径、任务编号或已有状态。自动下载只允许受支持的抖音地址。隔离版不会执行真实联网总结。

也支持直接提交单个任务对象、任务数组、`rawBatchText`、`codexOutput`，或可识别的纯文本视频列表。单次请求体上限为 25 MiB。任务数量受请求体和本机资源限制，不应理解为无限。

有新增且全部成功时返回 HTTP 201，全部重复时返回 200。脚本须检查 ok 为真。202 表示结果待核实，207 表示有部分异常，请核对明细后再处理。

- ingestedCount 仅计新增任务，duplicateCount 计重复项。重复投递不会更新已有笔记或任务。
- queuedSummarizeCount 表示已排队数量。查看最终结果需用读取票据核对任务。
- items 只给出原始下标、状态、总结排队情况和必要的错误码。rejectedCount、failedCount、pendingCount 分别表示拒收、失败、结果待核实的条数。
- 尚未提供独立投递编号。网络中断或结果未知时，先在应用核对已入库记录。不同短链没有共同作品编号时可能无法离线去重。

### 管理与暂停

外部修改、删除、清理、主动总结和触发同步的接口均返回 403。请在应用内操作。

应急暂停时先正常退出，在可执行文件旁新建空文件 disable-ingress.flag，再启动。此时不开放 HTTP，不扫描收件箱。恢复前先退出，移走此文件后重启，重新读取新票据。上次已提交、结果未知的总结请先核实再手动补试。

## 四、文件收件箱

每个环境使用自己数据目录下的 `inbox/`。正式版为 `data/inbox/`，开发版为 `runtime/dev-data/inbox/`。自动测试使用本轮临时目录中的 `inbox/`。

- 支持 `.json`、`.md` 和 `.txt`。
- `.json` 可以是单个任务、任务数组，或包含 `tasks` 数组的对象。
- `.md` 和 `.txt` 会先尝试解析视频列表，无法识别时按文档任务导入，是否排队取决于自动总结设置。
- 投递方先在同一目录写入临时文件并完整关闭，再原子改名为 `.json`、`.md` 或 `.txt`。程序约每 3 秒扫描一次。明确提交成功后，原文件移动到同一环境的 `inbox/processed/`。
- 空文件会等待重试。不支持的格式、以点开头的文件和 `README.txt` 会跳过。投递时先在别处写完整，再放进 `inbox/`。导入后查任务列表确认内容和条数，仅凭文件被移动无法判断总结是否完成。

数据进入只读保护后，收件箱监听暂停。

## 五、错误与安全边界

| 结果 | 含义和处理 |
| --- | --- |
| HTTP `400` | 无法解析、输入不完整或任务日期无效。按逐条回执修正原件后重投 |
| HTTP `401` / `403` | 票据缺失、过期、环境不符或操作未授权。重新读取当前登记与票据，不要猜端口或反复重试 |
| HTTP `202` / `207` | 存在待核对或部分失败条目。保留原件，按回执中的条目状态处理，不要整批盲目重发 |
| HTTP `423`，`STORE_READ_ONLY` | 数据处于只读保护。停止写入，保留现场，并按响应中的 `protection` 信息恢复 |
| HTTP `500`，`INTERNAL_ERROR` 或具体 `code` | 未处理异常。保留响应、请求类型和发生时间后排查，不要自动反复重试写操作 |

本地接口只监听 `127.0.0.1`，拒绝网页来源并要求短期权限票据。它仍不能防御同一 Windows 用户下可以读取进程或票据文件的恶意程序，也不能代理到局域网或公网。调试记录需要脱敏，不要附上权限票据、`auth.json`、`settings.json`、`douyin-sync.json`、密钥、私人笔记、图片、备份或完整数据目录。长期凭据的系统加密不替代本机短期票据的访问控制。

接口返回 `ok: true` 只说明该次接口动作成功。总结、同步或后续异步处理是否完成，要继续核对对应状态和最终任务内容。
