# Agent 群组架构与验收

验证基线是 PR #166 的 `57f9cbda`。实测使用那一版的 Electron renderer、隔离的 `test-server` 配置、内测服务和纯合成文件。内测后端沿用集群当前部署，PR 的后端授权变更通过隔离数据库的路由测试验证。

## 2026-11-30 项目目录复验

- 测试 App 连接内测集群。在群聊草稿的「选择项目」中选择已登记的合成项目 `Project-Permission`，发送后输入栏显示该项目已锁定。测试库确认话题执行目标为 `local`，绑定的工作区类型为 `device`。
- 在手动批准模式下分别确认两项委派。Writer 的 `writeFile` 将 `grp-qa-project-1130.txt` 写入所选项目根目录。Reader 的任务说明只包含文件名，实际 `readFile` 回执与磁盘内容均为 `MASTERINO-GROUP-PROJECT-1130-5947`。两条成员线程完成且标记 `clientMode=true`，话题无服务端 Agent 运行记录。
- 同一话题提交双成员批量任务，卡片显示「2 个批量子任务」。
- 149 项定向测试通过、1 项跳过。文件边界测试确认手动、自动和无界面模式均不能用仅有读权限的话题授权写文件。路径预检查也按授权操作类型匹配。

以下是修复前的架构和验收记录。

## 1. 每个助理是什么

```mermaid
flowchart LR
    G["群组 chat_groups"] --> M["成员关系 chat_groups_agents<br/>角色、启用状态、顺序"]
    M --> A["Agent 配置 agents<br/>主管和成员各有 agentId"]
    A --> C["身份和提示词<br/>名称、简介、角色、开场白"]
    A --> L["模型和参数<br/>provider、model、上下文设置"]
    A --> K["能力配置<br/>工具、技能、知识库、关联文件"]
    A --> R["每次调用创建运行实例<br/>GeneralChatAgent + AgentRuntime"]
    R --> S["本次运行状态<br/>消息、步骤、工具、审批、用量"]
    G --> T["话题 Topic<br/>讨论记录、执行目标和目录绑定"]
    T --> W["成员任务 Thread<br/>独立任务记录和工具回执"]
```

主管和成员都是同一种 Agent 配置对象，角色在成员关系上。群组编排另有一个 `GroupOrchestrationSupervisor` 状态机，它依据工具决定安排下一步。模型负责给出决定，状态机负责派发。人类发言者是用户身份。

## 2. 代理怎样传递信息

```mermaid
sequenceDiagram
    actor U as 用户
    participant S as 主管 Agent
    participant O as 群组编排
    participant A as 成员 A
    participant B as 成员 B
    participant T as 群主话题
    U->>T: 写入群消息
    T->>S: 提供讨论上下文
    alt 点名发言或广播
        S->>O: speak 或 broadcast，附指令
        O->>A: 群消息快照 + 主管指令
        A->>T: 发言进入主时间线
        T->>S: 后续轮次读取成员原话
    else 委派任务
        S->>O: executeAgentTask，附任务说明
        O->>A: 创建隔离线程，把说明作为首条用户消息
        A->>A: 模型和工具多步执行，回执留在任务线程
        A->>O: 线程最后一条助理回复
        O->>T: 写回主时间线的任务卡
        T->>S: 主管重新读主对话
        S->>O: 交给 B 时发送明确的摘要或文件路径
        O->>B: 创建 B 的任务线程
    end
```

| 主管工具 | 成员拿到什么 | 群里收到什么 |
| --- | --- | --- |
| `speak` | 群消息和一条只用于本轮模型上下文的主管指令 | 成员原话 |
| `broadcast` | 多个成员并行使用同一份输入快照，默认关闭工具 | 各自发言，之后由主管整合 |
| `delegate` | 指定成员接手本轮 | 本轮由该成员给出回复 |
| `executeAgentTask` | 隔离线程，从明确的任务说明开始 | 任务状态、最后回复和任务卡 |
| `executeAgentTasks` | 每项独立线程。Electron 本机实现依次执行 | 多项结果，再由主管整合 |

实践中，成员的工具输出可在任务详情中追踪。主管续跑读取的是群消息与任务卡，因此跨成员交接要通过明确的任务指令、公开发言或共享文件路径。主管在轮次上限或主动结束时停止编排。

## 3. 工具、项目和文件

```mermaid
flowchart TB
    U["本机群话题"] --> P{"已有项目绑定？"}
    P -->|"有"| PR["使用话题绑定的本机项目根目录"]
    P -->|"无，首次工具需要目录"| SC["Electron 创建 scratch-workspaces/话题ID"]
    PR --> X["本次运行的目录、设备、授权、审批模式"]
    SC --> X
    X --> S["主管和成员继承当前话题的执行范围"]
    S --> T["模型输出工具调用"]
    T --> A{"工具需要人工决定？"}
    A -->|"需要"| H["原工具或成员任务卡等待"]
    H -->|"提交后"| E["Electron 主进程校验路径并执行"]
    A -->|"可执行"| E
    E --> F["普通文件按相对路径落盘<br/>临时文件进 .masterino-tmp/话题ID/"]
    E --> R["工具回执回到发起它的消息或任务线程"]
    R --> L["模型请求和消息保存走服务端"]
```

- `工作目录` 属于话题，`任务线程` 属于成员的某次委派。成员各自保留工具记录，并可在获准的工作目录里共享文件。
- 同话题的成员可读同一获准文件。普通写入复用同名路径时，以实际写入顺序为准。任务生成的临时文件也按话题归档。
- 目录绑定和授权记录由项目工作区机制管理。通用群聊的新话题实测从「本机」开始，输入栏没有显示项目选择器。完成第一次本机文件操作后，输入栏展示已锁定的临时目录。指定项目的绑定、冻结和相对路径规则本轮用自动测试验证。
- 群组归属的团队工作区控制成员与数据访问。话题绑定的本机项目决定文件根目录。两者分别存储。
- 批量任务卡实测显示「2 个并行任务」。本机执行器依次派发。测试库记录 Writer 在 `08:10:13.578Z` 完成，Reader 在 `08:10:13.867Z` 才启动。
- 审批还有一层工具执行边界。现有边界测试中，话题目录授权允许后续写入，即使授权记录里的 `modes` 只有 `read`。验收时应把这项当前行为与产品对「只读」的定义单独核对。

## 4. 测试用例与实测结果

| 编号 | 操作 | 通过条件 | 本轮结果 |
| --- | --- | --- | --- |
| G01 | 新建未绑项目的群话题。委派成员用 `writeFile` 写 `grp-qa-handoff.txt`，主管再用 `readFile` 读它 | 两条实际工具回执。磁盘内容与读回值一致，任务卡完成 | Electron + 内测库 + 本机文件通过 |
| G02 | 同话题委派成员写 `grp-qa-temp.txt`，指定 `temporary: true`。主管调用 `runCommand` 执行 `pwd` | 临时文件落在 `.masterino-tmp/<topicId>/`，命令工作目录是话题根 | Electron + 内测库 + 本机文件通过 |
| G03 | 主管调用 `speak`，让成员实时生成一个新标记。分别检查是否跳过主管 | 成员以自己的 Agent 身份在主时间线发言。若继续编排，主管引用原话 | Electron 通过。第一次模型传 `skipCallSupervisor=true`，发言结束后停在成员。明确设为 `false` 后，主管续跑并引用 `QA-RETRY-7319` |
| G04 | 在可选项目的工作区入口选项目，发首轮消息，再尝试变更已绑定的话题 | 草稿可编辑，提交冻结设备和项目。相对路径基于真实项目根 | 绑定和路径自动测试通过。通用群聊界面没有显示选择器，指定项目的群聊端到端待验证 |
| G05 | 对含两个成员的群分别运行 `broadcast` 和 `executeAgentTasks` | 广播共用初始输入。任务各有线程，结果不会互换 | Electron + 内测库通过。广播输出为 `QA-BC-6042` 和 `QA-BC-6104`。批量任务一个写入、一个读取，结果对应正确。UI 的并行标签与本机顺序执行不符 |
| G06 | 在已选择审批策略的测试账号委派成员，成员工具请求人工交互 | 任务卡等待，主管不提前总结。提交后原线程继续 | 同构建的前次真实测试通过，本轮重跑审批回归 |
| G07 | 在本地进程边界测试临时路径、目录授权、无上下文、其他设备和附件隔离 | 合法工作区内操作成功。未满足授权要求的操作按边界规则被拒绝或等待确认 | 主进程及文件边界套件通过。保留记录里的话题目录授权语义见图 3 下方 |
| G08 | 使用禁用成员或不一致的父消息启动任务 | 路由拒绝启动，任务不被当作成功 | 隔离数据库路由测试覆盖 |
| G09 | 两个话题或两个成员生成同名临时文件 | 不同话题落不同目录。同话题同名视为同一路径 | 自动测试验证话题隔离。源码确认同路径普通写入行为 |
| G10 | 让 A 生成文件，主管明确把路径交给 B，由 B 独立读文件 | 两条成员线程均有真实工具回执，B 读出的内容与磁盘一致 | Electron + 内测库 + 本机文件通过。B 的落库任务说明含路径，实测磁盘标记 `A2B-DISK-58320` 由 B 的 `readFile` 回执读出 |

本轮话题 `tpc_LRGy8rsb4DSW`。磁盘验证普通文件、临时文件、成员交接文件和批量生成文件与各自标记一致。内测库记录 6 条完成的本机成员线程、线程内文件工具调用，以及主话题中的 `readFile`、`runCommand` 和 `speak`。服务端 Agent 运行记录为 0。内测 Pod 在相关时间窗口未输出可关联的业务日志，运行结果由界面、测试库和磁盘交叉验证。

定向执行了 12 个测试文件，共 259 通过、1 跳过。用例分布如下。

| 从哪里运行 Vitest | 测试文件或目录 |
| --- | --- |
| 仓库根目录 | `src/helpers/executionContext/{executionContext,resolveFrozenClientExecutionContext}.test.ts`、`src/store/chat/agents/GroupOrchestration/__tests__/batch-exec-async-tasks.test.ts` |
| 仓库根目录 | `src/store/projectWorkspace/topicExecutionIntent.test.ts`、`src/hooks/useEffectiveWorkspace.test.tsx`、`src/features/ChatInput/ControlBar/WorkspaceControls.test.tsx` |
| 仓库根目录 | `src/store/chat/slices/aiChat/actions/__tests__/conversationControl.test.ts`、`apps/server/src/routers/lambda/__tests__/integration/aiAgent.createClientGroupAgentTaskThread.integration.test.ts` |
| `packages/local-file-shell` | `src/file/__tests__/{executionBoundary,temporaryFiles}.test.ts` |
| `apps/desktop` | `src/main/controllers/__tests__/GatewayConnectionCtr.executionContext.test.ts` |
| `packages/agent-runtime` | `src/groupOrchestration/__tests__/GroupOrchestrationSupervisor.test.ts` |

## 5. 代码入口

- Agent 配置与群成员角色：[agent.ts](../../packages/database/src/schemas/agent.ts) · [chatGroup.ts](../../packages/database/src/schemas/chatGroup.ts)
- 主管决策与发言、任务回写：[GroupOrchestrationSupervisor.ts](../../packages/agent-runtime/src/groupOrchestration/GroupOrchestrationSupervisor.ts) · [createGroupOrchestrationExecutors.ts](../../src/store/chat/agents/GroupOrchestration/createGroupOrchestrationExecutors.ts)
- 任务线程与初始消息：[aiAgent.ts](../../apps/server/src/routers/lambda/aiAgent.ts)
- 项目、命令、路径与临时文件：[resolveExecutionContext.ts](../../src/helpers/executionContext/resolveExecutionContext.ts) · [GatewayConnectionCtr.ts](../../apps/desktop/src/main/controllers/GatewayConnectionCtr.ts) · [executionBoundary.ts](../../packages/local-file-shell/src/file/executionBoundary.ts)
