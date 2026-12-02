# pigy

[English](./README.md) · [完整设计文档](./docs/swarm-design.md)

给 `pi` 写的零外部依赖扩展包，包含两个独立扩展：

1. **`swarm`**（[`extensions/swarm`](./extensions/swarm/index.ts)）：共享消息板多 Agent 蜂群，支持跨厂商混编模型、零 Token 休眠唤醒、`git worktree` 隔离、会话重启复活、4 标签实时交互看板（`Alt+S`）与编辑器上方常驻迷你条（`Alt+L`）。
2. **`progress-reminder`**（[`extensions/progress-reminder`](./extensions/progress-reminder/index.ts)）：可配置范围的两层过程性进度汇报提醒（默认仅对 Gemini 生效，可按配置切为全局、自定义白名单或关闭）。

---

## 安装与使用

从 npm 安装：

```bash
pi install npm:@ghosard/pigy
```

或从 GitHub 安装：

```bash
pi install git:github.com/ghosard/pigy
```

或单次临时挂载试跑：

```bash
pi -e git:github.com/ghosard/pigy
```

---

## 1. `swarm`（跨模型共享看板蜂群）

### 命令与快捷键

- `/swarm <任务>`（或直接口头让 Agent 开 swarm）：初始化蜂群并由主协调者拆活派给多个 worker
- `/swarm board` 或 **`Alt+S`**：打开 4 标签实时交互看板：
  - `1` / `2` / `3` / `4` 或 `Tab` 切换 **`Overview`**（`plan.json` 目标与线程 `done/active/pending` 状态 + 带 TrueColor 像素蜜蜂动画的多列成员卡片 + 报错/配额高亮 + 折叠已终止成员）、**`Board`**（多行换行完整消息流 + `c` 频道过滤 + `Enter` 全文阅读器 + `g`/`#` 跳 `#seq` + `n`/`p` 追踪引用 + 彩色 `@mention` 与 `[done]` 高亮）、**`Members`**（花名册 + `Enter` 详情页 + **`M` 键跨厂商热切模型选择器**）、**`Graph`**（`@mention` 协作有向边统计与未回复点名预警）
  - 按 `m` 打开底部内联输入框，直接发 `@worker ...` 上板并实时唤醒目标成员（`Enter` 发送、`Esc` 取消）
  - `↑/↓` 滚动、`j/k` 选成员、`K` 终止 worker 并清理 worktree、`Esc/q` 关闭
- `/swarm live` 或 **`Alt+L`**：切换编辑器上方常驻 2～4 行实时蜂群迷你条（带成员彩色蜜蜂徽章、工作动画、配额告警与最新 `#seq` 预览）
- `/swarm status`：查看简短状态摘要
- `/swarm stop`：停止并清理所有存活 worker

### 工具与核心机制

- **4 个工具**：`swarm`（`status` / `models` / `add` / `model` / `kill` / `title` / `channel` / `plan`）、`post_message`、`read_board`、`swarm_wait`
- **纯文件系统看板 + `fs.watch` 实时唤醒**：`<sessionId>.pigy-swarm/` 下维护 `swarm.json`、`board.jsonl`、`members.json`、`plan.json`；`fs.watch` 去抖实时监听配合定时轮询补偿
- **零 Token 休眠与会话/分支继承**：worker 跑在长驻 `pi --mode rpc` 进程里，主会话退出时优雅停机为 `stopped`（保留会话与 worktree 供重启复活）；`fork` 不仅安全跳过未写完的半行 JSONL 复制父会话，还可直接基于源 worker 分支创建新 worktree
- **跨模型热切与配额错误识别**：支持含斜杠的模型 ID（如 `openrouter/google/gemini-2.5-flash`），记录 `desired_model` / `applied_model`，自动将 `429` / `quota` / `MODEL_NOT_IN_PLAN` 归类为 `quota` 错误并在看板高亮，随时按 `M` 或调 `swarm{action:"model"}` 保留上下文换模型续跑
- **4 道确定性守卫 + 零 Token 僵局巡检**：未读提醒（`before_agent_start`）、防瞎睡（`swarm_wait`）、防漏读停机（`agent_before_settle`）、以及每 90 秒纯代码僵局检测
- **工作区隔离**：`workspace: "share"` 创建独立 `git worktree`，`workspace: "branch"` 创建本地 clone，`kill` 时自动清理

---

## 2. `progress-reminder`（可配置范围的两层进度提醒）

默认 `scope: "gemini"`（只命中 `api` 以 `google-` 开头、`provider` 以 `google` 开头或 `model` 含 `gemini` 的模型）；支持随时切到全局或自定义模型白名单，且在 `pigy-swarm` 后台 worker 子进程内自动跳过：

1. **`before_agent_start`**：仅当当前模型命中范围时，往 `systemPrompt` 附加简短进度汇报规则（默认英文，可在配置中通过 `systemRule` 自定义中文）。
2. **`turn_end`**：检查当轮 `AssistantMessage` 真实使用的模型；若连续静默调工具达到阈值（默认 5 轮或 60 秒），注入 1 次临时进度提醒，下一轮 `turn_end` 自动从上下文清出。
3. **实时切换命令 `/progress`**：
   - `/progress status`：查看当前生效范围、配置来源和当前模型是否命中
   - `/progress gemini`：仅对 Gemini 生效（默认，并持久化到 `~/.pi/agent/settings.json`）
   - `/progress all`：全局所有模型生效
   - `/progress custom <p1,p2>`：仅对匹配子串的模型生效（如 `/progress custom gemini,deepseek`）
   - `/progress off`：关闭

### 配置优先级（从高到低）

1. **环境变量**：`PIGY_PROGRESS_SCOPE`（`gemini|all|custom|off`）、`PIGY_PROGRESS_MODELS`、`PIGY_PROGRESS_THINKING_LEVELS`、`PIGY_PROGRESS_TURNS`、`PIGY_PROGRESS_SECONDS`、`PIGY_PROGRESS_MAX`
2. **项目级配置**：`<项目根目录>/.pi/pigy.json`（`{ "progressReminder": { ... } }`）
3. **全局配置**：`~/.pi/agent/settings.json` 中的 `pigy.progressReminder`（支持 `scope`、`models`、`thinkingLevels`、`minSilentTurns`、`minSilentSeconds`、`maxRemindersPerStreak`、`systemRule`、`reminderText`）
4. **内置默认**：`scope: "gemini"`、`minSilentTurns: 5`、`minSilentSeconds: 60`、`maxRemindersPerStreak: 1`

---

## 测试

```bash
npm test
```

## 许可协议

[MIT](./LICENSE)
