# Agent Flow

在 Orca 右侧边栏显示当前 workspace 的 **agent 会话树**：每个 agent/subagent 一张圆角卡片，显示任务名、执行状态、token 消耗，并用曲线连接父子调用关系。

支持五种本机数据源：

- **OpenCode**（`session_v2` / `session`）
- **Claude Code**（`~/.claude/projects/**/*.jsonl` 及 `subagents/*.meta.json`）
- **Pi**（`~/.pi/agent/sessions/**/*.jsonl` 及 `~/.pi/agent/subagents/`）
- **Kiro**（`~/.kiro/sessions/<workspace-hash>/<session-id>/session.json` 及 `messages.jsonl`）
- **Orca orchestration**（`orchestration.db` 中的 Run / Task / Dispatch / worker）

![Agent Flow 面板（示例数据）](docs/preview.png)

> 只支持 **本机 workspace**。远程 workspace 和 Codex 等 agent 留作后续扩展。

## 跟随当前会话

- 面板会读取 Orca 当前聚焦的 terminal tab，并自动切换到该 agent 的会话。
- 在 Claude / OpenCode / Pi / Kiro 的 terminal 之间切换后，Agent Flow 顶部选中的会话会跟着变。
- 手动从下拉框选择其他会话时，会保持手动选择，直到下一次切换 Orca terminal。
- 默认只列出 **Orca 当前打开的 agent 会话**；关闭的 Claude / OpenCode / Pi / Kiro 会话会从列表移除。
  可以在设置里关闭 **Show only open sessions** 查看全部历史会话。

## 只显示本轮 agent

默认情况下，每棵树只显示 **根会话 + 最近一轮对话触发的 subagent**：

- 当你发送新的用户消息后，上一轮的 subagent 会自动从图上消失，只保留本轮启动的 agent。
- “触发”按 subagent 会话 / transcript 的创建时间与最近一条用户消息的时间比较；没有创建时间的记录会保守保留。
- 根会话始终显示；本轮尚未完成的 subagent 会继续以“执行中”或“等待”状态刷新。
- Orchestration 是 Run / Task 视图，不受这个筛选影响。
- 也可以直接点面板顶部的 **本轮 / 全部** 切换；它会同步写入同一个设置。
- 需要回看整个会话的历史 agent 时，在设置里打开 **Show all agents in the session**。

## 布局

- 每个节点固定大小（约 148×60），不再使用“缩进 + 纵向列表”。
- 采用紧凑的 tidy tree 网状布局：同一层节点横向排开，父节点居中在子节点上方。
- 父子关系用曲线连接；orchestration dispatch 边会加粗。
- 节点右上角显示**最近一轮**执行时长；运行中的这一轮会随面板刷新持续增长。
- 鼠标悬浮可看到总执行时长和轮数，例如 `total execution: 47m · 20 turns`。
- 节点较多时横向 / 纵向滚动，不会互相覆盖。

> “一轮”的口径：
> - **OpenCode**：用户消息发出 → 该轮最后一条 assistant message 完成（运行中则到当前）
> - **Pi**：用户消息 → 该轮最后一条 assistant / toolResult
> - **Claude Code**：用户消息 → 该轮最后一条 assistant / tool result
> - **Kiro**：真实用户消息 → 该轮最后一条 assistant / tool result（包含后台 job 结束后的自动唤醒 turn；通知和 synthetic user 消息不算新的一轮）
> - **Orchestration**：关联到打开的 agent 会话后取该会话的最近一轮；未关联时不显示时间

![Orchestration dispatch 树（合成示例数据）](docs/preview-orchestration.png)

## 数据来源

| 数据 | 来源 |
| --- | --- |
| 当前 workspace | Orca `workspace.readContext` / `workspace.list` |
| 顶层 agent 状态 | Orca `agents.list` / `agent.status.changed` |
| 当前聚焦的 agent | `orca terminal list --include-visual-layouts` 的 `activeTabId` / active leaf |
| 会话列表 | 五种数据源各自发现，合并到顶部下拉框：[OC] / [CC] / [Pi] / [Kiro] / [ORC] |
| 打开/关闭过滤 | `agents.list` 的 `sessionId` 与会话根 id 精确匹配；关闭的 terminal 不在列表中 |
| 父子关系（OpenCode） | `session_v2.parent_id`；task 工具的 `state.metadata.sessionId` |
| 父子关系（Claude Code） | `<session>/subagents/agent-*.meta.json` 的 `toolUseId` → 主 transcript 的 `Task` tool_use |
| 父子关系（Pi） | 子会话里的 `customType: "subagent-owner"` → `parentSessionId` |
| 父子关系（Kiro） | 子会话 `session.json` 的 `parentSessionId` / `_meta.kiro.serverSession.ownerSessionId`（`createdReason: "subagent"`）；fork/tangent 会话仍算独立根会话 |
| 父子关系（Orchestration） | `dispatch_contexts.creator_dispatch_id`；没有 creator 时回退到 `tasks.parent_id` |
| 任务名 | OpenCode `title` / task `state.title`；Claude `ai-title` / meta.description；Pi `session_info.name` / 首条用户消息；Kiro `session.json` 的 `title` / subagent job 的 `description`；Orchestration `display_name` / `task_title` / spec |
| 状态 | Orca agent state；OpenCode task status + time_busy/time_idle；Claude meta.finished + stop_reason；Pi stopReason；Kiro `session.json.status` + 未决 `pending_interaction` + `turn_end.stopReason`；Orchestration task status + worker state + decision gate |
| token | 各来源 transcript 的 usage；Kiro 的 `messages.jsonl` 不记录 token，卡片显示 `—`；Orchestration 按 `assignee_orca_session_id` 关联到打开的 agent 会话后取该会话 token |
| 费用 | OpenCode `session_v2.cost`；Pi `usage.cost.total`；Claude / Orchestration 没有可读费用时显示 0 或未知；Kiro 记录的是 credits（来自 `creditSplit` / `usage_summary`），悬停 tooltip 显示 `credits: …` |

默认路径：

```text
~/.local/share/opencode/opencode.db
~/.claude
~/.pi/agent
~/.kiro
<Orca data dir>/orca/orchestration.db
```

也可以在 Orca 的 **Settings → Plugins → Agent Flow** 里填写自定义路径，或分别关闭某个数据源。

## 开发

本仓库就是插件的源码仓库，`orca-plugin.json` 在仓库根目录。

```sh
orca plugin validate .
node --test test/*.test.mjs
orca plugin dev load .
```

首次加载是 `trusted-worker`，需要审批。Orca 会打印类似：

```sh
orca plugin dev load . --approve <fingerprint>
```

然后在 Orca 右侧边栏打开 **Agent Flow**。顶部下拉框可以切换 OpenCode / Claude Code / Pi / Kiro / Orca orchestration 的会话；切换 Orca terminal 时面板会自动跟随。

热重载与日志：

```sh
orca plugin dev watch .
orca plugin logs local.agent-flow
```

截图：

```sh
orca plugin shot local.agent-flow --panel flow
```

卸载开发插件：

```sh
orca plugin dev unload .
```

## 发布

发布本仓库的 `main` 分支即可。Orca 的插件目录要求 **`orca-plugin.json` 在公开 GitHub 仓库的根目录**，并会用最新的 `vX.Y.Z` tag 固定到具体 commit 和文件哈希。

### 1. 本地验证

```sh
orca plugin validate .
orca plugin inspect .
orca plugin release-entry .
```

### 2. 推送并打 tag

```sh
git push origin main
git tag v0.3.0
git push origin v0.3.0
```

如果版本已经发布过，先更新 `orca-plugin.json` 的 `version`，再打新的 tag。

### 3. 加入社区目录

给仓库加 GitHub topic：

```sh
gh repo edit --add-topic orca-plugin
```

或在 GitHub 仓库页的 **About → Topics** 里添加 `orca-plugin`。

目录会自动发现：

```text
https://onorca.dev/plugins/JohnBuffalo/orca-agent-flow
```

通常一小时内出现在 Orca 的社区插件目录里。社区目录是自动收录，不是人工审核。

### 4. 用户安装

目录收录后：

```sh
orca plugin install johnbuffalo.agent-flow
```

或者绕过目录，直接从 Git 安装：

```sh
orca plugin install JohnBuffalo/orca-agent-flow@v0.3.0
```

因为插件是 `trusted-worker`（Full access），首次安装会要求审批，Orca 会打印类似：

```sh
orca plugin install JohnBuffalo/orca-agent-flow --approve ap1-...
```

### 本地安装

不发布也可以直接安装本机目录：

```sh
orca plugin install .
```

### 发布到官方目录

官方目录是 `stablyai/orca-plugins`，需要向该仓库提交 PR，把插件放到 `plugins/agent-flow/`，更新 `orca-catalog.json`，并通过官方 review。官方目录更适合经过长期维护、覆盖面和稳定性都准备好的插件；社区目录是自动收录，适合先发布。

### 发布前检查

- `orca-plugin.json` 在仓库根目录
- `id` 使用 kebab-case；安装标识由仓库 owner 派生，例如 `johnbuffalo.agent-flow`
- 有 MIT/Apache 等 SPDX license，并带 `LICENSE` 文件
- 没有可执行文件、原生模块、压缩包、符号链接；图片/字体按 Orca 规则
- 版本 tag 为 `vX.Y.Z`
- `orca plugin validate .` 通过
- `cover` / `screenshots` 可选；`cover` 需 16:10、至少 800×500，`screenshots` 至少 1280×800。当前 `docs/preview*.png` 是竖版面板截图，不要直接作为 `screenshots` 写进 manifest。

## 结构

```text
orca-plugin.json         manifest（format 2）
src/worker.mjs           Orca worker：设置、workspace、打开会话过滤、快照 handler
src/core.mjs             纯数据整形：token、状态、树、Orca agent 匹配
src/focus.mjs            读取当前聚焦的 terminal tab
src/opencode.mjs         只读 OpenCode SQLite 适配器
src/claude.mjs           只读 Claude Code JSONL 适配器
src/pi.mjs               只读 Pi JSONL 适配器
src/kiro.mjs             只读 Kiro 会话目录适配器
src/orchestration.mjs    只读 Orca orchestration Run / Task / Dispatch 适配器
panel/index.html         面板入口
panel/styles.css         面板样式
panel/app.js             面板逻辑与 SVG 曲线
test/                    node --test 单元测试
```

## 状态映射

- 顶层会话优先使用 Orca 的 `working / blocked / waiting / done`。
  - 匹配顺序：最后一条 assistant 消息 → 会话标题 → 更新时间。
- OpenCode 子 agent：task `state.status`（`running` → 执行中，`completed` → 完成，`error` → 失败）；缺失时用 `time_busy / time_idle / idle_outcome` 推断。
- Claude Code 子 agent：`meta.finished: true` → 完成；父会话仍在运行 → 执行中；父会话已结束但子 agent 未完成 → 已中断。
- Pi 子 agent：最后一条 assistant 的 `stopReason`（`stop` → 完成，`error` → 失败，`aborted` → 已中断，`toolUse` → 执行中）。
- Kiro 子 agent：`session.json.status`（`in_progress` → 执行中，`waiting_on_user` 或未决 `pending_interaction` → 等待，`completed` / `idle` → 完成，`failed` → 失败）；`turn_end.stopReason` 为取消类时显示已中断，父会话 job 结束状态和 `sub_agent_complete` 用作补充。
- 没有任何状态线索时显示“未知”。

## 已知限制

- OpenCode 的 SQLite 表结构、Claude Code / Pi 的 JSONL、Kiro 的 `session.json` + `messages.jsonl`、Orca `orchestration.db` 都不是公开契约，升级后可能需要更新适配器。
- Pi 的 subagent 需要安装 `pi-subagent-sessions` 扩展；没有扩展时只显示顶层 Pi 会话。
- Claude Code 的嵌套 subagent 通过 `toolUseId` 还原；如果旧版本 meta 缺少该字段，子 agent 会挂到根会话下。
- Kiro 的 `messages.jsonl` 只记录 credits 和耗时，不暴露 token usage，因此 Kiro 会话的 token 显示 `—`；悬停 tooltip 会显示 credits。Kiro 子 agent 通过 `session.json` 的 `parentSessionId` / `createdReason: "subagent"` 还原，fork/tangent 会话不会挂成子 agent。
- Kiro 的打开会话匹配依赖 Orca 的 Kiro hooks 提供的 `sessionId`；没有 hook 记录时可以用设置里的 **Show only open sessions** 关闭过滤来查看历史会话。
- Orca orchestration 的 token 依赖 `assignee_orca_session_id` 能关联到一个当前打开的 agent 会话；未关联时显示 `tokens —`。
- 当前聚焦的 terminal 依赖 Orca CLI 的 `terminal list --include-visual-layouts`；CLI 不可用时退化为不自动跟随。
- Claude Code 没有逐条消息的执行时长字段，只能用“用户回合首尾”估算；OpenCode 和 Pi 使用各自记录的消息时长。
- “仅本轮”按最近一条用户消息的时间与 subagent 创建时间比较；transcript 缺少可靠创建时间时会保守地保留该 agent。
- Orchestration 的 task 若没有关联到当前打开的 agent 会话，就没有可用的执行时长，卡片不显示时间。
- 只读，不读取消息正文（只读标题和 usage）；但插件本身是 `trusted-worker`，安装时按 Full access 审批。
- 远程 workspace 目前只显示错误提示，不读取远端文件。

## 后续可加

1. 多个数据源同时显示（fleet 视图）。
2. 远程 host hub。
3. 横向/纵向布局切换、节点折叠、token 明细弹层。
4. Orchestration 的跨 Run / 远程 dispatch 合并。
