[English](./README.md) | **简体中文**

![Trifold 横幅：Your agents, one graph. · npx trifold](https://raw.githubusercontent.com/liubf21/trifold/main/docs/assets/trifold-banner-light.webp)

# Trifold

> **打造硅基生命的启动程序。**

[![MIT 许可证](https://img.shields.io/badge/license-MIT-171717.svg)](./LICENSE)
[![CI](https://github.com/liubf21/trifold/actions/workflows/ci.yml/badge.svg)](https://github.com/liubf21/trifold/actions/workflows/ci.yml)

Trifold 把 Claude Code、Codex 等编程工具的本地会话连成一张任务图。Agent 拿到上游结论后，可以直接查阅另一款工具的原始输出。你改了一个决定，Trifold 会标出哪些工作需要重新检查。[观看演示](https://www.youtube.com/watch?v=QFqc9opBEv8)


![Trifold 用一张依赖图连接 Claude Code、Codex 和 Antigravity：并行运行、点开卡片看轨迹和上游原始输出、人工拍板、局部重跑、自动推进](https://raw.githubusercontent.com/liubf21/trifold/main/docs/assets/trifold-demo.gif)

[![在 YouTube 看完整演示](https://raw.githubusercontent.com/liubf21/trifold/main/docs/assets/trifold-watch.svg)](https://www.youtube.com/watch?v=QFqc9opBEv8)

## 用 Trifold 排查 Trifold 的画布卡顿

一张有 94 个探索点的任务图，拖起来明显卡顿。**我们就在这张图上，让两个 Agent 查原因。**

Codex 在隔离实验中测出，`pointermove` 事件处理耗时的 **P95 只有 0.1 ms**。Antigravity 用 Chrome 追踪实际页面，再用 Trifold 的 `read-session` 查阅 Codex 的会话，对照两边的结果。慢的是浏览器反复重绘画布，而不是处理鼠标事件。

维护者拍板后，[PR #94](https://github.com/liubf21/trifold/pull/94) 调整了画布的渲染方式，[只改了两个文件](https://github.com/liubf21/trifold/commit/81b67c2db021670c0c5eb03be0e70ce33a2d210f)，没有重写布局算法。

<details>
<summary>展开看实验：关掉点阵背景，拖动就流畅了吗？</summary>

Antigravity 在 Chrome 中把实际页面缩放到 12.8%，模拟一次分 50 步的拖动。下表是本地排查时整次拖动的耗时，不是合入前后的性能基准。

| 实验条件 | 拖动总耗时 |
| --- | ---: |
| 原始画布 | 4,036 ms |
| 隐藏点阵背景 | 4,063 ms |
| 隐藏点阵，并将任务图放到独立合成层 | 1,251 ms |

单独隐藏点阵并没有改善。最终方案**保留了点阵**，让它[在独立的图层上移动](https://github.com/liubf21/trifold/blob/81b67c2db021670c0c5eb03be0e70ce33a2d210f/web/src/styles/trifold.css#L1611-L1622)。评审者随后追问：放大画布时文字会不会变糊？[查看截图对比结果](https://github.com/liubf21/trifold/pull/94#discussion_r4976293298)。

</details>

## 快速开始

使用 **Node.js 22.x（22.18 起）或 24+**。npm 版无需克隆仓库或构建前端：

```bash
npx trifold
```

如果默认环境是 Node.js 20 或较早的 22.x，改用 `npx -p node@24 npx trifold`，仅本次使用 Node.js 24，不改全局版本。

浏览器会自动打开 [本地界面](http://127.0.0.1:4319)。保持终端运行，按 Ctrl+C 停止服务。

启动时若没有目标，Trifold 会自动创建「**新手示例 · 给待办清单加功能**」。点 **先做选择** → 选一个功能 → **确认决定**。看到 **运行就绪点 (2)**，就可以并行设计操作流程和编写测试用例了。到这里无需安装 AI 工具，也不会调用模型。

界面默认跟随浏览器语言，点侧栏底部的语言图标（或在 **设置** 中）可切换 English / 简体中文。点侧栏顶部的 **总览** 可跨目标查看运行中、待拍板、失败及最近 1 小时完成的探索点。

[**图文上手：跑完示例、新建自己的目标、排查工具离线**](./docs/getting-started.zh-CN.md) · [从源码启动](./CONTRIBUTING.md#run-a-local-checkout)

要让 AI 规划或执行，先在本机配置 Claude Code、Codex、Antigravity (AGY)、DeepSeek Harness (DSH) 或 [Cursor Agent](docs/agent-playbook.md#cursor-agent) 中的一种。AI 规划和执行可能消耗额度；只选择可信的目录，AI 可以执行命令并修改文件。

### 用 CLI 操作目标

保持服务运行，在另一个终端使用同版本的 CLI。下文的 `trifold` 也可替换为 `npx trifold`（npm 版）或 `node bin/trifold.mjs`（同一份源码）。用 `trifold --help` 确认支持以下命令。若服务端口不是默认值，将 `TRIFOLD_API_URL` 设为启动时打印的地址。将 `goal` 设为 `trifold create-goal` 返回的目标 ID，或在 `trifold graph` 中核对过的目标 ID。

```bash
trifold status --goal "$goal"
trifold run-ready --goal "$goal"
trifold wait --goal "$goal" --timeout 300
```

`status` 列出运行中的工作、待拍板问题、失败节点和已上报的 Token、缓存及费用统计。`run-ready` **只预览**下一批就绪步骤（退出码 3）。核对工作目录与探索点后，执行 `trifold run-ready --goal "$goal" --yes` 才会启动。`wait` 等待已有工作，`idle` 不代表全部完成，超时退出码为 124。

[建图示例（不调用模型）](./docs/agent-playbook.md#11-build-and-preview-a-graph) · [人工拍板或续跑](./docs/agent-playbook.md#answer-a-human-gate) · [查看用量账本](./docs/agent-playbook.md#read-the-ledger)

### 自检与常用选项

- `npx trifold doctor` 检查本机环境，不启动服务、不验证账号。给 Agent 使用时加 `--json`。
- `npx trifold install-skill` 将可选的 Skill 写入 `~/.agents/skills/trifold/SKILL.md`，会替换同名文件。用 `--dir <目录>` 指定存放 `SKILL.md` 的目录。
- `npx trifold --no-open --host 127.0.0.1 --port 0 --data-dir ./demo-data` 不打开浏览器，自动分配端口并打印地址。默认数据目录为 `~/.trifold`。请保持本机访问，不要把服务暴露到公网。
- 开发 Trifold 时，可用 `trifold serve --supervised` 启用显式平滑重载（通过 `trifold reload --yes` 触发，不监听文件变化），或用 `npm start -- --watch`（`trifold serve --watch`）等待执行器和规划器结束后再[更新后端](docs/agent-playbook.md#33-safe-rebuild--restart-after-code-edits)。仅用于可信代码；恢复自动推进可能产生费用。

常用时可执行 `npm install -g trifold`，之后直接用 `trifold`、`trifold doctor` 和 `trifold install-skill`。`trifold serve` 仍只启动服务，不打开浏览器。

## 我们在押注什么

Trifold 的设计建立在下面四个判断上：

- **顶级基模会持续高速进化，Agent 注定和模型协同进化。** 每一代新模型发布，模型厂商都会同步打磨自己的原生 CLI 与脚手架。第三方做一个厚重的通用 Agent 框架去卷这些细节，大概率每半年就会被原厂迭代碾平。Trifold 选择保持极薄，只站在各家原生工具之上做编排，不重复造轮子。
- **组合不同的头部 Agent，能打出 1+1>2 的效果。** 没有哪一家模型在所有环节都永远最强。把不同厂商的头部 Agent 放进同一个任务里分工、互审，才能打破单一模型的盲区——而单家厂商永远没有动力替你编排竞品，这一层必须保持中立。
- **共享原始轨迹，优于让 Agent 之间互相传话。** 让一个 Agent 写总结给另一个 Agent，看似自然，实则损耗极大：试过的弯路、报错现场和原始命令输出都会丢失。更好的方式是默认折叠、按需展开，让下游直接查上游的原始运行轨迹，看证据而不是听转述。
- **AI 干活真正的瓶颈在人：人要为交付兜底，却很难一开始说清意图。** 复杂任务不是写完一份完美需求就能放手等结果，人的真实意图往往是在看到中间产物、精细打磨调试的过程中逐步清晰的。既不该把人关在全自动黑盒外面，也不该逼人在一个线性聊天窗里反复拉扯直到上下文污染——你应该能随时锁定关键决策、改一个节点，只让受影响的下游重算。

**我们不押注什么：** 改几行代码、问一个小问题，单开一个聊天窗口依然最快，用不着画图；现阶段也别指望「一次提示词 + 全自动黑盒」能稳交付复杂工程。单个模型和单个会话都是随时可换的耗材，真正应该留在你本地的，是任务图里的依赖关系、原始证据和人的拍板记录。

## 为什么叫 Trifold

名字与核心机制借用了刘慈欣《三体》中的三个意象：

- **质子展开（Fold）**：画布上默认只呈现一个个简洁的探索点，把冗长 token 折叠起来；需要排查细节时，再按需展开对应的完整 Session。
- **思维透明**：三体人没有“想”与“说”的隔阂，思维直接可读。传统多 Agent 依赖消息摘要互相转述，容易丢失细节；Trifold 通过 `read-session` 让不同 Agent 直接读取上游原始 Session，减少传话损耗。
- **三层控点与思想钢印（Tri）**：复杂工作按 **目标 → 任务 → 探索点** 分层联动。人工只需在关键探索点落锁（类似“思想钢印”，规划器不会静默改写），其余分支由 Agent 并行推进。

## 核心机制

### 单一连线与四类元素

**目标（Goal）** 定义结果与工作目录，**任务（Task）** 归类相关工作，**探索点（Point）** 对应一次 Agent 执行或人工拍板。**连线（Edge）** 只有一种语义：`A → B` 表示 B 依赖 A。

### 上下文组织：按需复用缓存或跨点取证

- **分叉或续接（复用 KV Cache）**：探索点默认可继承一个同执行器上游的 Session 前缀，用于复用 **KV Cache**（实际命中率取决于模型服务端）。同一任务内的单线路径，五种工具都可以续写原会话。分支或跨任务时，Claude Code 与 Codex 可通过 `fork` 另开分支；Antigravity（`agy`）、DSH 和 Cursor 遇到分支或跨任务时默认新开会话。检测到有损压缩时，自动继承也会改用新会话。
- **跨执行器读 Session**：先看结论卡片，再检索事件索引，最后按编号读取单条事件。两个执行器不必共享原生会话。
- **内联人工决策**：没有独立 Session 的人工结论（如「p99 超过 400 ms 就回滚」）直接写入输入上下文。

### 写到一半，输入变了怎么办？

比如，AI 正在写开发任务单，你把「批量完成」改成了「到期提醒」。依赖旧选择的操作流程和测试用例会标为「已过期」（`stale`），无关的工作不用重跑。提交任务单时，Trifold 会核对启动时记录的版本和依赖。如果输入已变，草稿仍可查阅，但不能放行下一步。

### 自动推进与可移植 Skill

[自动推进](./docs/agent-playbook.md#13-operator-execution-pattern-parallel-waves--gates)**默认关闭**，开启时或开启后重启服务均可能产生费用。临时失败或中断后，支持的执行器最多可[自动续跑两次](./docs/agent-playbook.md#unattended-recovery)。归档任务和手动停止的探索点不会自动重启。它无需调用规划模型，每个目标默认最多同时运行三个就绪的 `pending` 探索点，可在目标设置里改成 1 到 16。未归档任务中有探索点执行失败时，整个目标暂停自动启动新步骤；人工决策关卡（`needs_human`）仅阻断其下游步骤，无关分支可继续推进；正在运行的步骤不受影响。

可用 `trifold create-task`、`trifold archive-task "$task"` 与 `trifold restore-task "$task"` 新建、归档或恢复任务（运行中的 Agent 也可在当前目标内按授权调用）。归档会让任务退出规划和就绪调度，不停止已有运行，不删除历史，依赖仍然有效。`trifold edit "$point" --effort medium` 设置单个探索点的思考强度偏好，`--effort default` 恢复默认。Cursor 和 DSH 不支持单独设置强度。

[可移植 Skill](./skills/trifold/SKILL.md) 指导 Agent 按需取证、请求人工决策和提交结果。不同工具的安装目录见[各执行器的安装路径](./docs/agent-playbook.md#21-worker-skill-and-injected-environment-variables)。

### 导入原生 Session

如果排查或开发已经进行到一半，可点击侧栏的 **导入原生 Session**，把 Antigravity、Claude Code、Codex、Cursor 或 DSH 的可用历史会话整理为目标，回看记录或接着做。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/liubf21/trifold/main/docs/assets/trifold-hero-dark.png">
  <img src="https://raw.githubusercontent.com/liubf21/trifold/main/docs/assets/trifold-hero.png" alt="Billing v2 任务图：Webhook 审查、结账压测和灰度决策共同支撑一份迁移手册">
</picture>

## 研究方向

Trifold 既是可直接使用的本地工具，也是验证“图式 Agent 范式”的开放实验场。核心研究议题同步在 GitHub Issues 中公开讨论：

| 方向 | 关注问题 | 状态 |
| --- | --- | --- |
| [KV Cache 复用与防压缩](https://github.com/liubf21/trifold/issues/1) | 什么时候新开会话比继续使用已压缩的上下文更准确？ | 实测中 |
| [并行因果一致性与人类主权](https://github.com/liubf21/trifold/issues/2) | 依赖快照防漂移、人工思想钢印锁定，以及并行分支冲突检测与最小重算边界 | 部分已实现 |
| [多执行器通用编排](https://github.com/liubf21/trifold/issues/3) | 基于可移植 `SKILL.md` 与极简适配器，在 Claude Code、Codex、Antigravity、DSH、Cursor 之外拓展其他主流 CLI | 进行中 |
| [零成本轨迹诊断与安全自举（RSI）](https://github.com/liubf21/trifold/issues/4) | 基于确定性遥测诊断冗余循环，以及 Agent 团队安全自举迭代协议 | 进行中 |

## 参与贡献

[开发环境与检查清单](./CONTRIBUTING.md) · [更新日志](./CHANGELOG.md) · [安全说明](./SECURITY.md) · [报告问题或建议功能](https://github.com/liubf21/trifold/issues/new/choose)

## 面向 AI Agent

操作目标请从 [CLI 操作手册](./docs/agent-playbook.md) 开始。已在探索点内执行时，请按 [Worker Skill](./skills/trifold/SKILL.md) 使用注入的 CLI 和 ID。仓库约定见 [AGENTS.md](./AGENTS.md)，集成协议见 [HTTP 与 SSE 附录](./docs/http-api.md)。

## 许可证

[MIT](./LICENSE)
