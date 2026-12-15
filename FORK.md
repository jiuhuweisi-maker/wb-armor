# 本 Fork 说明（jiuhuweisi-maker/wb-armor）

这是 [Bailan766/wb-armor](https://github.com/Bailan766/wb-armor) 的**自用增强分支**。
上游负责内核与破甲能力；本分支只做一件事：**把链路在 Windows + Codex 桌面版上真正跑通并长期稳定**，
把踩过的坑全部固化成可复用脚本，不改动上游的工程约定。

基线：`origin/main` @ `9bdce0e`。本分支相对上游一共 1 个提交（`0199b2a`）+ 下列文档。

---

## 一、修了什么（代码层）

| 文件 | 问题 | 修复 |
|---|---|---|
| `gw/workbuddy2api/server/responses_adapter.py` | 反代发的 SSE 事件不符合 Codex 的 Responses API：`realtime.response` / `text` / 缺 `status`、`phase`，导致重启后 assistant 回复不落盘、会话丢失 | 事件对象统一为 `response`，文本块用 `output_text`，assistant item 补 `status: completed` / `phase: commentary`；`_convert_content_for_chat()` 把 `input_image/image` 转 `image_url`，恢复图片输入 |
| `wbarmor/core.py` | 28 个模型全部变成同名 slug，目录里 display_name/description 被覆盖成默认名，图片模态丢失 | `models_from_bridge()` 保留桥返回的真实模型名；`sync_catalog()` 强制覆盖 display/description、同名 slug 去重、把 `image` 加进 `input_modalities` |
| `src/ig5-bridge.mjs` | 流式终止判定只看固定字符串，误把 `responses.stream.incomplete` 当成结束；上游首块是错误帧时不兜底；兜底分支 `t0` 未定义、`ERR_HTTP_HEADERS_SENT` | 逐块正则识别 `response.(completed\|failed\|incomplete)` 与 `event: error`；首块传输错误走免费档兜底；`t0` 提到分支外，headers 已发送时不再重复写 |

## 二、加了什么（一键环境）

| 文件 | 作用 |
|---|---|
| `start.ps1` | 幂等拉起 8788 / 8790 / 4097 / 8792 四个服务，已在跑就跳过；处理 WorkBuddy Node 与 venv Python 绝对路径、`NO_PROXY` |
| `codex-crash-guard.ps1` | 启动竞态守护：检测 Codex 桌面版已知的 `Connection for host ID local not found` 错误弹窗并自动重启一次；单实例锁 + 日志 |
| `setup-env.ps1` | 把「起服务」和「守护」串成一步；守护在前台运行，关窗口即停，服务不受影响 |
| `一键配置环境.cmd` | **推荐入口**。双击即拉四服务并在最小化窗口运行守护；纯 ASCII + CRLF，规避 `cmd.exe` 代码页与换行解析问题 |
| `safe-restart-codex.cmd` | 安全重启 Codex：等旧进程退出、延迟后用 MSIX 别名启动，规避启动竞态 |
| `一键启动.cmd` / `启动Codex守护.cmd` | 旧入口，保留兼容；新用户只用「一键配置环境.cmd」即可 |

## 三、Codex 桌面版更新后的坑（脚本化）

> 场景：在 Codex 弹窗里点了 **Check for Updates**（`26.1117.4957.0` → `26.1120.6357.0`）之后，
> 新版本启动报 `windows_runtime_framework_gate_hydration_failed: attempt to write a readonly database`，
> 进程一起就退，界面表现为「打不开 / 第一次没加载模型」。

根因是 `~/.codex/.codex-global-state.sqlite` 残留了热日志 `-journal`，SQLite 判定库为只读；
同时更新把 `config.toml` 的默认模型重置成 catalog 里没有的名字。
修复已固化为 `fix-codex-update.ps1`，双击 `修复Codex更新.cmd` 即可一键处理：

1. 备份并删除陈旧 `.codex-global-state.sqlite-journal`（保守：先备份再删）；
2. 给 `CodexSandboxUsers` 补 `.codex` 目录与 SQLite 文件的写权限；
3. 检查 `config.toml` 的默认模型是否在 catalog 中，缺失则回退到 `deepseek-v4.1-flash-sg`；
4. 输出只读检测与配置校验结果。

## 四、验收

- 四端口：8788 / 8788 / 4097 / 8792 全部 ONLINE；
- `/v1/models` 返回 28 个模型，slug 唯一、含图片模态；
- Codex 重启后 assistant 回复写入 `~/.codex/sessions/**/rollout-*.jsonl`；
- 更新后修复脚本跑完，新日志 `bootstrap failed / readonly database / ERR_SQLITE` 命中数为 0。

## 五、边界

- 本分支不改上游的模型源、不改 `config.toml` 的服务档位；默认模型只在本机 `~/.codex` 里设置。
- 上游更新时按需 rebase，冲突优先保留上游内核改动 + 本分支的几处定点修复。

## 六、2026-12-02 补修：一键配置环境窗口秒退 / 服务起不来

**现象**：双击 `一键配置环境.cmd` 窗口一闪就没了，服务进程没起来。

**根因**：WorkBuddy 内置 Node 版本目录更新为 `22.23.4-6`，之前装在该目录下的全局包
`opencode` 丢失（`$env:APPDATA\npm\opencode.cmd` 也不存在）。`start.ps1` 找不到 opencode
就 `throw '未找到 opencode CLI'`，而 `setup-env.ps1` 是 `$ErrorActionPreference='Stop'`，
异常一抛整个脚本终止，`start /min` 的最小化窗口随即关闭。

**修复**：
- `start.ps1`：4097 从「致命错误」降级为「警告继续」——找不到 opencode 只提示，
  主链路 8788 / 8790 / 8792 照常启动，Codex 仍可用；候选路径补上
  `D://Program Files\nodejs\opencode.cmd` 等独立 node 安装位置。
- `setup-env.ps1`：用 try/catch 包住服务启动，单个服务异常不再终止整条链路；
  新增 `Write-Setup()`，所有输出同步写入 `logs/setup-env.log`，窗口秒退也能查到原因。
- 恢复 opencode：`node npm-cli.js install -g opencode-ai`（registry 直连即可，
  不要设失效的 17890 代理），opencode 落在 WorkBuddy node 目录，正好命中候选路径。
- 编码：改完的 `.ps1` 保持 UTF-8 BOM + CRLF（PS 5.1 要求）。

**验收**：`setup-env.ps1 -GuardSeconds 8` EXITCODE=0，日志完整，8788/8790/4097/8792 全 ONLINE，
守护正常启动，opencode 单独运行 6 秒后进程存活且 4097 监听。


## 七、2026-12-15 补修：MCP 插件 unsupported call / 推理强度锁定 / API 渠道

**现象**：Codex 26.1201 会话里 `mcp__cua_repl` / `mcp__windows_mcp` / `mcp__prompt_optimizer` 全部返回 `unsupported call`；
模型选择器里推理强度只有「高」改不了；8788 刚启动时状态显示 OFFLINE。

**根因**：
- MCP server 实际全部 `ready`（缓存状态可见），不是没加载；Codex 26.x 把 MCP 工具按 `type:"namespace"` 分组下发，
  `ig5-bridge` 旧 `norm()` 把整个 namespace 压成一个无参数的扁平函数 `mcp__cua_repl`，模型只能照这个名字调用；
  且 Codex 路由按 `(namespace, name)` 分派，扁平名 `mcp__cua_repl__js` 同样不认，必须回写成
  `{type:"function_call", namespace:"mcp__cua_repl", name:"js"}`。
- `codebuddy_proxy.py` 旧 `MAX_TOOLS=30` 会把展开后的 400+ 工具截断，排在后面的 windows-mcp/codex_apps 工具全部丢失。
- `~/.codex/ig5-model-catalog.json` 每个模型的 `supported_reasoning_levels` 只有 `none/high`，客户端没有档位可选。
- `start.ps1` 只等 3 秒就查状态，而 8788（workbuddy2api）冷启动需要 60-90 秒，导致误报 OFFLINE。

**修复**：
- `src/ig5-bridge.mjs`（v14）：
  - namespace 工具展开为 `flat = ns__name` 并登记映射；上游返回的 `function_call` 事件/JSON 自动写回 `namespace + name`；
    多轮历史里带 `namespace` 的 `function_call` 还原为扁平名发给上游；流式 SSE 按事件块改写，未见终止事件仍补 `response.failed`。
  - 破甲注入统一：有 `instructions` 时追加到末尾，否则作为独立 `developer/system` 消息块前置，不覆盖原生指令；两条渠道共用。
  - `reasoning.effort` 映射并打印 `reasoning.map` 日志（DeepSeek 官方渠道 low/high/max，主渠道透传 `reasoning_effort`）。
  - `previous_response_id` 会话状态缓存（64 条 LRU），自动还原历史。
  - 新增自带 Key 的 `Deepseek-V4.1-Flash (api)`（slug `deepseek-v4.1-flash-api`，上游 `deepseek-flash`）：
    与主渠道共用破甲/工具/状态链/推理映射，只替换 endpoint 与 Bearer 鉴权；Key 从 `.env` 读取，不写进代码/配置。
  - 上游 400/415/422 命中图片/视觉错误时自动把 `input_image` 降级为文字占位并重试一次；客户端断开时 abort 上游请求。
- `gw/workbuddy2api/server/responses_adapter.py`：`reasoning_content` → `response.reasoning_text.delta` 等 reasoning 事件流；
  usage 明细回传 `cached_tokens` / `reasoning_tokens`；`parallel_tool_calls` 透传、补齐 `output_index` 与 `function_call_arguments.done`；
  `text.format`（json_object / json_schema）→ `response_format`。
- `gw/workbuddy2api/server/codebuddy_proxy.py`：`MAX_TOOLS` 改为可配置，默认 512（原 30 截断）。
- `wbarmor/core.py`：`sync_catalog` 为所有模型补全 `supported_reasoning_levels`（low/medium/high/xhigh/max；API 渠道 low/high/max）、
  `context_window=1000000`、`max_context_window`、`max_output_tokens=393216`、`effective_context_window_percent=95`。
- `start.ps1` / `setup-env.ps1`：轮询等待 8788/8790/8792/4097 就绪（最多 150s/120s）再报状态。
- 验收脚本：`scripts/e2e_verify.py`（13 项全过；另用 `codex exec` 实测 `mcp__cua_repl__js` 返回 42）。
