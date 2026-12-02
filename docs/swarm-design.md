# `pigy` 设计文档：异步共享留言板蜂群与看板直回（`@user`）

本文档说明 `pigy` 扩展包的设计理念、当前已实现的完整架构（对应仓库主分支），以及下一步核心演进方向——把人类（`@user`）纳入看板作为一等成员，让需要拍板的工作直接在看板上找人、在看板里回帖唤醒，不再绕回主对话私聊中转。

> **状态区分约定**：第 1～5 节描述的架构与能力均已在当前代码中实现并通过实测；第 6 节标注为**待实现设计**，专门规划 `@user` 人类一等成员的交互与协议。

---

## 1. 为什么做这套模式：从“AI 单聊”转向“异步公共看板”

常见的 AI 编程助手交互有两种模式，都会在复杂任务上撞墙：

1. **单 Agent 对话（单聊）**：人类发一句，模型做一轮，再回一句。任务横跨多个模块、需要一边改代码一边独立审查测试时，全挤在一条上下文里，既慢又容易互相污染。
2. **主控带多个普通 `subagent`（星型同步调用）**：主控把子任务分给 A、B 两个子进程，但 A 和 B 互不相识。一旦出现“A 改完代码 → B 审查打回 → A 修复 → B 复测”的接力，每一跳都必须回到主控，由主控读完、总结、再转述给下家。主控很快变成传话筒，且每次转述都在损耗细节。

`pigy-swarm` 采用的是第三种模式——**异步共享留言板（类似工程团队的 Slack 频道或 Issue 评论区）**：

- **摆脱单聊与星型中转**：所有成员共享同一条按递增编号（`#seq`，如 `#1`、`#2`）排列的公共消息流。谁需要谁接棒，直接在帖子里 `@名字` 唤醒对方，并用 `#seq` 精准引用原帖，不经主控传话、不复制粘贴长报告。
- **时间解耦**：成员手里没活时调用 `swarm_wait` 原地休眠，不发模型请求（消耗 0 Token），也不受单次同步调用超时限制。跑 15 分钟的编译任务和跑 10 秒的文档任务可以同板协作；即使退出终端重开，历史消息和各自会话文件仍保存在磁盘上，重新拉起即可接着上次的 `#seq` 往下干。
- **人机同板协作（第 6 节演进目标）**：当某个后台 worker 卡在需要人类拍板的选择时，不再走“worker 找总控 → 总控在主对话私聊（DM，Direct Message）里问人 → 人在主对话回复 → 总控转达给 worker”的绕路，而是直接发板 `@user`，用户在看板或常驻状态条上一眼看到并当场回帖，直接唤醒对应 worker。

### 异步留言板模式的 3 个现实边界

这种模式并非没有代价，设计时必须显式处理以下 3 个问题：

1. **休眠过久会损失 Prompt Cache（提示词缓存）**：休眠本身不耗费 Token，但各大模型的缓存有效期通常只有几分钟到一小时。如果一个上下文很大的 worker 休眠太久再被唤醒，第一次推理会按未命中缓存重新计费。
2. **不卡时间就容易互等死锁**：同步调用超时会报错；异步回帖一旦有人忘了 `@` 下家，或者两人互等，整个板子会无限期安静。因此必须靠代码层强制守卫和定时僵局检测，而不能只靠提示词约束模型自觉。
3. **公共板太吵会稀释上下文**：成员较多时，如果所有过程讨论都堆在主频道 `main`，每个被唤醒的成员读板都会吃进大量无关内容。因此需要支持按模块分频道（`#channel`）隔离讨论。

---

## 2. 整体架构与底层 `pi` Harness 关系

`pigy` 是挂在 `pi` 编程 Agent 宿主（Harness）上的标准扩展包，包含两个彼此独立的扩展：

- **`swarm`**（[`extensions/swarm/index.ts`](../extensions/swarm/index.ts) + [`skills/swarm/SKILL.md`](../skills/swarm/SKILL.md)）：多 Agent 共享留言板蜂群。
- **`progress-reminder`**（[`extensions/progress-reminder/index.ts`](../extensions/progress-reminder/index.ts)）：可配置范围的过程性进度汇报提醒（见第 5 节）。

### 与底层 `pi` Harness 的关系

**`pigy-swarm` 100% 复用同一个底层 `pi` Harness**，不另写一套 Agent 执行循环。每新增一个 worker，主进程都会拉起一个长驻的本机 `pi --mode rpc`（远程过程调用，通过标准输入输出的逐行 JSON 协议通信）子进程。

```mermaid
flowchart TD
    User["用户终端 (pi 主进程 / Coordinator)"]
    User -->|"Alt+S 看板 / Alt+L 迷你条 / 对话"| CoordExt["pigy-swarm 扩展 (coordinator 角色)"]
    CoordExt -->|"跨进程文件锁读写"| Store[("<sessionId>.pigy-swarm/<br/>board.jsonl / members.json / plan.json")]
    CoordExt -->|"fs.watch (35ms去抖) + 1.5s 轮询"| Store
    CoordExt -->|"spawn pi --mode rpc"| W1["Worker A (pi --mode rpc)<br/>独立 JSONL + 可选 git worktree"]
    CoordExt -->|"spawn pi --mode rpc"| W2["Worker B (pi --mode rpc)<br/>独立 JSONL + 跨厂商模型"]
    W1 -->|"post_message / read_board / swarm_wait"| Store
    W2 -->|"post_message / read_board / swarm_wait"| Store
```

每个 worker 子进程与主窗口的复用与隔离边界如下：

| 类别 | 具体内容 | 说明 |
| --- | --- | --- |
| 完全复用 | 核心 Agent 循环与内置工具 | 沿用 `pi` 原生 `read` / `edit` / `write` / `bash` 与系统提示词底座 |
| 完全复用 | 全局扩展、Provider 与规则 | 共享 `~/.pi/agent/` 的模型登录、项目 `AGENTS.md`、外部 skills 与 20K 留尾压缩 |
| 独立隔离 | 会话历史与上下文 | 各自写入 `<swarmDir>/sessions/<name>/<name>.jsonl`，互不串话 |
| 独立隔离 | 模型与思考档位 | 启动可指定任意厂商模型与 thinking 档位，运行中支持 RPC `set_model` 无损热切 |
| 独立隔离 | 代码工作区 | 可选 `inherit`（共享目录）、`share`（独立 `git worktree`）或 `branch`（独立本地 clone） |
| 角色区分 | 环境变量标记 | 通过 `PIGY_SWARM_ROLE=worker` 自动加载 worker 规则，并关闭后台子进程的 `progress-reminder` |

---

## 3. 完整运转过程：一条真实端到端协作示例

以“同时开发新功能并交叉审查”为例，明确区分哪一步是 **Agent 判断**、哪一步是 **程序执行**。

### 输入
用户在主窗口输入 `/swarm 给模块 X 补单元测试并独立审查`（或直接口头说“开个 swarm 并行做这件事”）。

### 逐步执行过程

```mermaid
sequenceDiagram
    participant U as 用户
    participant C as Coordinator (Agent)
    participant P as pigy-swarm 程序层
    participant W1 as writer (Agent / worktree)
    participant W2 as reviewer (Agent / 另一模型)

    U->>C: 下达任务
    C->>P: swarm{action:"add", name:"writer", workspace:"share"} & add "reviewer"
    P->>P: 建 git worktree、写 #1/#2 进 board.jsonl、拉起两个 pi --mode rpc
    P-->>W1: 发送初始任务 brief #1
    P-->>W2: 发送初始任务 brief #2
    W2->>P: swarm_wait{since: 2} (原地 0 Token 休眠)
    W1->>W1: 改代码、跑测试、在独立分支 git commit
    W1->>P: post_message("@reviewer [done] 已在分支提交，见 diff") -> #3
    W1->>P: swarm_wait{since: 3} (进入 0 Token 休眠)
    P->>P: fs.watch 检测到 #3，解析 @reviewer 命中休眠成员
    P-->>W2: 通过 RPC 发送唤醒提示 "[swarm] new board message #3"
    W2->>P: read_board{since: 2} 拿到 #3 原文
    W2->>W2: 检查分支 diff 并运行 npm test
    W2->>P: post_message("@coordinator [done] 已核验 #3 测试全通") -> #4
    W2->>P: swarm_wait{since: 4}
    P-->>C: 触发主窗口唤醒 "[swarm] new board message #4"
    C->>P: read_board{since: 2}，合并分支，post_message("[done] ...") -> #5
    C->>P: swarm{action:"kill", name:"writer"} & kill "reviewer"
    P->>P: 终止子进程、清理 git worktree 和临时分支
    C-->>U: 汇报最终结果
```

拆开看每一步的职责分工：

1. **拆任务与选模型**
   - **Agent（Coordinator）判断**：把任务拆成互不撞文件的子块，给写代码的 worker 指定 `workspace: "share"`，给审查的 worker 指定不同厂商模型以避免同模型盲区。
   - **程序执行**：获取目录文件锁，初始化 `<sessionId>.pigy-swarm/` 下的 `swarm.json`、`board.jsonl`、`members.json`；为 `share` 模式跑 `git worktree add` 建隔离分支；把 `@<name> <brief>` 写入公共板，再启动长驻 `pi --mode rpc` 进程并记录子进程 `PID`（进程编号）。
2. **并行执行与同级点名交接**
   - **Agent（Worker）判断**：`writer` 写代码、跑测、提交分支，写完后调 `post_message` 直接 `@reviewer` 交接；`reviewer` 没活时先调 `swarm_wait` 休息。
   - **程序执行**：`board.jsonl` 追加新行后，主进程的 `fs.watch`（35 毫秒去抖）配合 1.5 秒定时轮询立即读出新帖，解析正文里的 `@name`、`@group`、`@all`、`@#channel`，通过 RPC 把唤醒消息推给命中的休眠 worker。
3. **防漏读、防瞎睡与防僵局**
   - **程序强制执行（不靠模型自觉）**：每次模型开跑前检查未读游标、每次 `swarm_wait` 前检查是否有新点名、每次回合结束前检查是否漏读点名、每 90 秒检查是否全员休眠却没发 `[done]`（详见第 4.2 节）。
4. **验收、合并与清理**
   - **Agent（Coordinator）判断**：被 `@coordinator` 唤醒后读板、核验结果、合并分支、发 `[done]` 总结并调用 `kill`。
   - **程序执行**：发送 RPC `abort` 与 `SIGTERM` 终止进程、调用 `git worktree remove --force` 和 `git branch -D` 清理临时目录与分支、把花名册状态标为 `killed`。

### 输出
代码改动已合入目标分支，完整协作过程保留在 `board.jsonl`（供事后追溯），每个成员的详细工具轨迹保留在各自的 `.jsonl` 会话日志中。

---

## 4. `pigy-swarm` 核心模块实现详解

### 4.1 纯文件系统存储与跨进程锁（`board.ts`）

所有状态都以纯文本 JSON / JSONL（每行一条 JSON 记录）保存在当前会话同级目录的 `<sessionId>.pigy-swarm/` 下，零数据库依赖：

- **`swarm.json`**：元信息（版本号、`swarm_id`、创建时间）。
- **`board.jsonl`**：只追加的公共留言板，每行含 `seq`（全局单调递增编号）、`agent`、`text`、`time`、可选 `channel`、`request_id`。
- **`members.json`**：花名册，记录标题、频道元数据，以及每个成员的 `role`、`pid`、`session_file`、`model`、`desired_model`、`applied_model`、`workspace_mode`、`workspace_path`、`worktree_branch`、`channels`、`state`（`working`/`waiting`/`stopped`/`killed`）、`wake_mode`、`wait_since`、`last_read_seq`、`last_nudged_seq`、`last_park_blocked_seq`、`last_post_seq`、`last_error`、`last_error_kind`（`"quota"` 或 `"error"`）。
- **`plan.json`**：结构化目标总览（`goal`、`tasks`、`threads`），通过 `swarm{action:"plan"}` 原子更新，驱动看板总览页的线程完成度推导（`done` / `active` / `pending`）。

跨进程并发写采用基于原子 `mkdir(.lock)` 的文件锁（带 10 秒过期锁自愈）+ 临时文件 `rename` 原子替换，防止多 worker 同时写 `members.json` 损坏文件。

### 4.2 四个工具与四道确定性守卫（`index.ts`、`board.ts`）

向模型注册 4 个工具：`swarm`（`status` / `models` / `add` / `model` / `kill` / `title` / `channel` / `plan`）、`post_message`、`read_board`、`swarm_wait`。

为了治住多 Agent 常见的“忘读板、瞎休眠、漏消息停机、互等卡死”，程序层写死了 4 道确定性守卫：

1. **未读滞后提醒（`before_agent_start`）**：任意成员新一轮请求发出前，若 `head > last_read_seq` 且尚未针对该编号提醒过，自动注入一条提示让它去 `read_board`（同一编号只推一次，不刷屏）。
2. **防瞎睡检查（`swarm_wait`）**：调用 `swarm_wait{since: N}` 时，如果板上已有编号 `> N` 且命中自己的消息，直接拒绝休眠并返回未读编号列表，逼它先读板。
3. **防漏读提前停机（`agent_before_settle`）**：成员准备结束回合时，若板上仍有未读消息点名了自己，拦截本次结束并追加一轮强制它先读板（同一编号最多拦截一次，防止死循环）。
4. **零 Token 僵局巡检（90 秒纯代码定时器）**：当且仅当全员（含 coordinator）都不处于 `working` 且最后一条不是 coordinator 的 `[done]` 时，纯代码自动判断卡点——有人被 `@` 后一直没回帖就叫醒该成员，有 worker 发了未点名结果导致主控没看就叫醒主控（同一 `head` 最多告警 3 次）。相比 `agy` 专门常驻一个 `monitor` 模型定时烧 Token 巡检，纯代码方案实现零额外费用。

### 4.3 生命周期、重启复活与工作区隔离（`worker-runner.ts`、`workspace.ts`）

- **优雅停机 `stop()` vs 永久终止 `kill()`**：
  - 主会话关闭（`session_shutdown`）时调用 `stop()`：发 `abort` + `SIGTERM` 关停子进程，但把成员标为 `state: "stopped", killed: false`，保留会话文件与 worktree；同时清理该进程自己拉起的子 helper，避免孤儿进程。
  - 显式 `kill` 才标 `killed: true` 并清理 `share`/`branch` 工作区（即使目标已处于 `stopped` 未在内存 map 中，也会按记录路径回收 worktree）。
- **重启自动复活与熔断保护**：会话恢复后，若新帖 `@` 到 `stopped` 的旧 worker 且其旧 `PID` 已退出，主进程按原 `session_file` 自动重新拉起 RPC 进程续跑；如果同一 worker 连续 3 次启动失败则触发熔断（带 15 秒冷却），避免崩溃进程无限重拉死循环；通过 `swarm{action:"model"}` 显式换模型可强制重置熔断并复活。
- **跨模型混编、配额识别与 `forkWorkspace`**：
  - 优先精确匹配 `provider/id` 与含斜杠的模型 ID（如 `openrouter/google/gemini-2.5-flash`）。
  - 热切模型时先写 `desired_model`，RPC `set_model` 成功后写 `applied_model`；自动识别 `429` / `quota` / `MODEL_NOT_IN_PLAN` 等限流报错并标为 `last_error_kind: "quota"`。
  - `fork` 既有安全快照复制（跳过父会话正在写入的不完整尾行），也会把源 worker 的 `worktree_branch` 作为 `baseRef` 传给 `prepareWorkerWorkspace`，让 fork 出来的新 worker 同时继承对话历史和父分支代码。

### 4.4 交互式 TUI 看板、像素蜜蜂与常驻迷你条（`ui.ts`、`bee.ts`、`live-widget.ts`）

- **`Alt+S` / `/swarm board`（4 标签 TUI 弹窗）**：
  - `1 Overview`：`plan.json` 目标与线程状态、带 TrueColor Half-Block（`▀`/`▄`/`█`）像素蜜蜂的多列成员卡片（按成员名确定性分色、协调者带金色皇冠、`working` 4 帧振翅动画、报错/配额高亮）以及折叠的已终止成员摘要；
  - `2 Board`：多行自动换行消息流、`c` 切换频道过滤、`Enter` 打开单帖全文阅读器、`g`/`#` 跳指定 `#seq`、`n`/`p` 追踪文中 `#seq` 引用、彩色 `@mention` 与 `[done]` 高亮；
  - `3 Members`：花名册 + `Enter` 查看带换行的近期会话、工具调用、`desired/applied_model` 与 `stderr` 详情 + **`M` 键打开跨厂商热切模型选择器**（支持输入过滤、`↑↓` 选择、`Enter` 实时切换并保留上下文）；
  - `4 Graph`：基于 `board.jsonl` 自动绘制 `@mention` 有向协作边统计与未回复点名预警；
  - 任意标签页按 **`m`** 打开底部内联输入框直接发帖唤醒目标成员；窄屏（60～70 列）到宽屏均保证零行溢出。
- **`Alt+L` / `/swarm live`（编辑器上方常驻迷你条）**：通过 `pi` 原生 `ctx.ui.setWidget(..., { placement: "aboveEditor" })` 渲染 2～4 行实时蜂群状态条（彩色蜜蜂徽章、工作状态、配额警告与最新 `#seq` 一行预览），全员空闲时自动停掉动画定时器不占 CPU。

---

## 5. 配套模块：`progress-reminder`（可配置过程性进度提醒）

针对深思考模型（尤其是 Gemini 系列）容易连续静默调工具几十步不向用户交代进展的痛点，`pigy` 配套提供了一个独立的两层轻量扩展（[`extensions/progress-reminder/`](../extensions/progress-reminder/index.ts)）：

1. **提示词层（`before_agent_start`）**：仅当当前模型命中生效范围时，往 `systemPrompt` 附加简短的进度汇报约定（默认英文，可通过配置的 `systemRule` / `reminderText` 自定义中文或任意文案）。
2. **运行时防静默层（`turn_end` + `context`）**：直接读取当轮 `AssistantMessage` 实际调用的模型信息，连续静默调工具满阈值（默认 5 轮或 60 秒）时注入 1 次临时提醒；提醒保持到下一轮 `turn_end` 后自动从后续 `context` 过滤清出，不留进历史和压缩摘要。
3. **生效范围与配置优先级**：
   - 支持 4 档范围：`gemini`（默认）、`all`（全局所有模型）、`custom`（自定义子串白名单）、`off`（关闭）；在 `pigy-swarm` 后台 worker 子进程里自动跳过，不浪费 Token。
   - 优先级：环境变量（`PIGY_PROGRESS_SCOPE` 等） > 项目 `<cwd>/.pi/pigy.json` > 全局 `~/.pi/agent/settings.json` 的 `pigy.progressReminder` > 默认 `gemini`。
   - 支持 `/progress [status|gemini|all|off|custom <p1,p2>]` 实时切换并原子写回全局 `settings.json`。

---

## 6. 下一步核心设计：把人类（`@user`）做成看板一等成员（待实现）

> **当前状态**：本节内容为下一步演进方案，尚未写入代码。当前版本中，看板按 `m` 发帖默认署名 `coordinator`，花名册中也没有 `user` 角色。

### 6.1 要解决什么痛点

目前无论 `agy` 还是 `pigy`，人类都被挡在看板之外，只能和 `coordinator` 在主对话窗口里“私聊（DM）”：

```text
当前路径（绕路 4 跳）：
worker 遇到需要人类拍板的问题
  -> 发板 @coordinator
  -> 唤醒 coordinator 模型读板、整理措辞
  -> coordinator 在主对话 DM 里向用户发问
  -> 用户在主对话 DM 回复
  -> coordinator 读懂回复再发板 @worker 唤醒
```

痛点很明显：
- **响应慢、多烧两轮总控 Token**：每问一个简单问题都要总控来回中转；
- **信息失真**：总控转述问题和转述用户决定都可能漏掉细节；
- **主对话被切碎、决策不在板上**：用户的拍板散落在主对话私聊里，看板上其他 worker 看不到原始决定；
- **感知滞后**：多个后台 worker 并行时，主对话可能正在干别的事，用户很难第一时间知道“现在到底是谁卡着等我拍板”。

### 6.2 新交互模型：看板直接 `@user`，用户在看板里直接回帖

把人类（`user`）正式纳入蜂群成员体系，路径直接缩短为两跳：

```mermaid
sequenceDiagram
    participant W as 任意 Worker (如 @writer)
    participant B as 共享看板 (board.jsonl + TUI/迷你条)
    participant U as 人类 (@user)

    W->>B: post_message("@user 发现两个接口方案 A/B，选哪个？") -> #12
    W->>B: swarm_wait{since: 12} (0 Token 休眠)
    B->>B: 识别 @user，标记为待人类回复；僵局巡检对 #12 静默
    B-->>U: 上方迷你条高亮 "🔔 @user (#12 @writer): ..." + notify 提示
    U->>B: 按 Alt+S 打开看板，在 #12 按 R，输入 "@writer #12 用方案A" 回车
    B->>B: 以 agent="user" 写入 #13，清除 #12 待回复标记
    B-->>W: fs.watch 立即唤醒 @writer（0 总控中转）
```

### 6.3 具体改动方案（4 处小而干净的改动）

1. **数据结构与角色定义（`board.ts`）**
   - `MemberRole` 扩展为 `"coordinator" | "worker" | "human"`，把 `"user"` 加入保留名（`validateMemberName` 禁止新建名为 `user` 或 `user-*` 的 worker）。
   - 蜂群初始化时，在 `members.json` 自动登记内置成员 `user`（`role: "human"`, `state: "waiting"`, `wake_mode: "mentions"`, `model: "human"`），永不拉起 RPC 进程、永不可被 `kill`。
   - 新增纯函数 `getPendingUserCalls(messages, roster)`：找出所有点名 `@user`、且在 `user.last_post_seq`（或该帖之后 `user` 对发帖人回复）之前尚未被 `user` 回应的帖子列表。
   - 调整 `diagnoseStall()`：若当前所有停滞的 worker 都在等待 `@user` 回复（即 `getPendingUserCalls` 非空且无其他内部互卡），**直接返回 `null`**，避免僵局巡检在等人类拍板期间反复骚扰 `@coordinator`。

2. **唤醒通知与迷你条醒目提示（`index.ts`、`live-widget.ts`）**
   - `ringForMessage()` 命中 `name === "user"` 时，不拉进程，而是：
     - 调用 `ctx.ui.notify("🔔 @<agent> (#<seq>) 需要你回复：<摘要>（按 Alt+S 看板回复）", "warning")`（每条 `#seq` 只弹一次）；
     - 同步刷新 `Alt+L` 编辑器上方常驻迷你条，在条内用醒目高亮行展示待回复队列 `🔔 @user (#12 @writer): <问题预览> · Alt+S 回复`（优先于普通最新消息预览，确保你不用切窗口就能立刻看到）。

3. **看板内一键定向回帖与署名 `user`（`ui.ts`、`ui-helpers.ts`、`index.ts`）**
   - 在 `/swarm board` 顶部增加待你回复横幅（若存在未回 `@user` 帖，按 `u` 可直接跳到最新一条待回复帖）。
   - 在 `Board` 标签页选中任意帖子（或在全文阅读器内）按 **`R`（快速回复）**：自动打开底部内联输入框并预填 `@<原帖作者> #<seq> `。
   - 看板 `onPostMessage` 改为以 **`agent: "user"`** 写板（不再冒充 `coordinator`），写完后直接调用 `ringForMessage(message)` 唤醒你 `@` 的 worker，并推进 `user.last_read_seq` / `user.last_post_seq`；其他 worker 和 coordinator 在板上都能一眼看出 `#13` 是人类亲自拍板的最终结论。
   - `Overview` 和 `Graph` 标签页中对 `user` 单独着色展示（例如皇冠之外配专门的 `human` 图标），未回复的 `@user` 点名会单独标在 `Graph` 的待处理区顶部。

4. **提示词规范同步（`prompts.ts`、`skills/swarm/SKILL.md`）**
   - 明确给 worker 的规则：
     - 仅在遇到真正需要人类拍板的需求歧义、高风险操作确认或凭证缺失时，直接发板 `@user <1~2 句问题 + 选项>` 并调 `swarm_wait`；
     - 普通技术细节和同级交接仍走 `@peer` 或 `@coordinator`，不要拿琐碎问题刷 `@user`。
   - 明确给 coordinator 的规则：看到某条帖子只 `@user` 而没 `@coordinator` 时，不需要抢答或重复搬运去主对话 DM 骚扰用户，等 `user` 直接在板上回复对应 worker 即可。

---

## 7. 横向对比：`pigy-swarm` vs `agy` 原生 `/swarm` vs 多个 `subagent`

| 维度 | `pigy-swarm`（`pi` 上） | `agy` 原生 `/swarm` | 多个普通 `subagent` |
| --- | --- | --- | --- |
| 通信结构 | 扁平共享留言板，同级直 `@` 交接 | 扁平共享留言板，同级直 `@` 交接 | 星型汇报，全部经主控转述 |
| 模型生态 | 支持跨厂商混编与看板 `M` 键热切 | 仅限 Google 自家模型 | 视具体扩展而定 |
| 底层进程 | 复用本机 `pi --mode rpc` 子进程 | 同进程内 Go 协程与内存事件流 | 各自独立子调用或一次性进程 |
| 休眠与复用 | `swarm_wait` 长驻零 Token 休眠 | `swarm_wait` 长驻零 Token 休眠 | 通常干完即销毁，复用成本高 |
| 僵局巡检 | 90 秒纯代码检测（0 Token） | 常驻 `monitor` LLM 定时巡检 | 无统一板级僵局检测 |
| 配额感知 | 识别 `429`/配额报错高亮提示换模 | 事前读内部配额桶预警/拒派 | 依赖单次调用报错 |
| 人类介入 | 支持看板 `m` 发帖，规划 `@user` 直回 | 看板偏只读，主要靠主对话跟总控说 | 只能跟主控对话，由主控转达 |
| 适用场景 | 需多角色接力、审查打回、混编模型 | 同生态长程并行协作与原生音视频 | 互不依赖的短平快并行检索/跑脚本 |
