# 小宗狮模型同步与长会话故障调查

基线为 2026-12-15 的 `800e847d`。从 Masterino 生产库只读事务、Langfuse 的 traces 和 observations、六张现场截图交叉核对。时间为北京时间，统计截至约 18:16。本文用案例代号，工号和会话对应表仅保存在排障人本机。线上没有发起复现请求。

## 对象与边界

| 对象 | 标识与归属 | 作用 |
| --- | --- | --- |
| AIHub 账号、能力、托管令牌 | 上游用户 ID、用户组、精确令牌 ID | Bridge 读组内 enabled abilities，再与开启限制的 model_limits 取交集。禁用用户、失效令牌返回空，归属冲突报错。凭据留在服务端。 |
| Masterino 绑定 | new_api_bindings.user_id → new_api_user_id、managed_token_id | 绑定就绪与可用模型集合是两件事。last_synced_at 不能代表最近一次静默读取时间。 |
| 模型目录 | managed_model_catalog.model_id，草稿、已发布版本、修订历史 | 全局发现是所有启用能力的并集。发布提供展示名、工具支持和对话窗口。系统级隐藏和下架独立于上游发现。 |
| 个人模型和运行投影 | ai_models 的用户、provider、model ID，目录 generation、availabilityVersion、revision | 手动同步会写个人行，静默检查按实时授权生成 DTO。发布容量、人工设置、有效的上游限制和用户启用偏好共同影响最终结果。 |
| 功能模型 | system_configs 的 managed_service_models，global → user，按任务覆盖 | historyCompress 是摘要任务，和当前聊天模型可以不同。主备都要通过同一用户授权；选中摘要模型的容量决定分块上限。 |
| 运行与消息 | 操作 ID、模型快照、topic、thread、父子消息 ID、工具调用 ID | 屏幕分页用来展示，模型运行使用选定分支。系统注入、记忆和附件估算只属于请求，不应作为数据库消息提交。 |
| 摘要 | message_groups、messages.message_group_id、coverage、previousSummaries | 先暂存源 ID 和版本，成功后事务提交摘要及覆盖范围。原文仍可回看，源文修改或切换分支时重新验证。 |

```mermaid
flowchart TD
  A[AIHub 启用的组能力] --> B[Bridge 全局发现]
  A --> C[Bridge 按用户组和指定令牌取交集]
  B --> D[后台待维护目录]
  D --> E[说明发布及独立上下架状态]
  C --> F[该用户可选的模型]
  E --> F
  G[个人启用偏好] --> F
  F --> H[主模型与本轮能力快照]
  C --> I[功能模型主备选取]
  E --> I
  J[全局配置与用户覆盖] --> I
  H --> K[系统注入前与发送前检查]
  K -->|需要压缩| L[选中分支的历史]
  L --> M[分块生成摘要]
  I --> M
  M -->|提交成功| N[摘要和未覆盖的尾部]
  N --> K
  K -->|可发送| O[服务端核对当前用户授权]
  O --> P[AIHub 聊天请求]
```

## 从上游到一次对话

1. 管理端 [ModelCatalogPage](../../apps/admin/src/pages/ModelCatalogPage.tsx) 合并 discover、list 和 availability。[modelCatalog 路由](../../apps/server/src/routers/lambda/modelCatalog.ts) 的无用户发现走 Bridge 的 GET /v1/models，有用户发现走精确绑定。[Bridge HTTP](../../apps/aihub-db-bridge/src/http.ts) 和 [SQL](../../apps/aihub-db-bridge/src/repository.ts) 分开实现两个口径。上游已发现、后台已发布、本地下架可同时成立，图 1 本身不能证明授权异常。发布、回滚和下架由 [repository](../../apps/server/src/services/modelCatalog/repository.ts) 变更版本并记录审计。
2. [NewApiService](../../apps/server/src/services/newApi/index.ts) 通过 Bridge 读用户授权，AIHub /v1/models 补能力，价格和状态接口补展示信息。绑定令牌用于服务端请求。手动同步还要协调个人记录和 provider 凭据。[EffectiveModelCatalog](../../apps/server/src/services/modelCatalog/index.ts) 依据用户、绑定、偏好和 generation 缓存投影，revision 是内容指纹。展示缓存无法授予调用权限，调用时还要经过 [runtimeGuard](../../apps/server/src/services/modelCatalog/runtimeGuard.ts)。
3. 客户端 [provider store](../../src/store/aiInfra/slices/aiProvider/action.ts) 先装入运行配置，再由 [SilentModelRefresh](../../src/features/SilentModelRefresh/index.tsx) 检查模型和功能模型。旧版焦点事件只刷新功能分配，发现页只刷新发现结果，普通周期和失败周期均为 30 分钟。手动刷新与 reset 会清掉覆盖层，迟到响应可能干扰新申请。
4. [streamingExecutor](../../src/store/chat/slices/aiChat/actions/streamingExecutor.ts) 按本次操作冻结主模型和摘要模型。[GeneralChatAgent](../../packages/agent-runtime/src/agents/GeneralChatAgent.ts) 在注入前按软阈值决定压缩。[chat service](../../src/services/chat/index.ts) 在注入系统、工具和媒体后再次按硬容量预检。服务端 Agent 另由 [RuntimeExecutors](../../apps/server/src/modules/AgentRuntime/RuntimeExecutors.ts) 执行。桌面普通对话经 [webapi/chat](../../src/app/(backend)/webapi/chat/%5Bprovider%5D/route.ts) 由服务端初始化运行时，经 newapi 分派到具体适配器，再请求 AIHub。
5. [功能分配](../../apps/server/src/services/serviceModels/index.ts) 对全局值叠加个人覆盖，按主备顺序查找可用模型。旧版手动 /compact 单次发完整摘要，自动路径调用 [分层压缩](../../packages/agent-runtime/src/utils/contextBudget/chunkedCompression.ts)。服务端路由按任务重新选模，版本变化可能导致请求中断。现场全局 historyCompress 主备同为 glm-5.3-flash，主模型不可用时该配置没有第二个选择。没有证据表明所有摘要失败均由它造成。
6. [MessageService](../../apps/server/src/services/message/index.ts) 按所有权、话题和分支取候选，[CompressionRepository](../../packages/database/src/repositories/compression/index.ts) 对比版本后提交。[MessageModel](../../packages/database/src/models/message.ts) 读取时校验覆盖。旧代码假设按时间和 ID 排序等于摘要时的顺序，还要求上一条消息恰好是父消息，平行工具结果、同时间戳、旧版根节点可能打破假设。任一验证失败会重新展开原文。

## 事故证据

| 案例 | 观察 | 结论及证据边界 |
| --- | --- | --- |
| A，图 4 | 2,365 条消息，8 条用户、1,185 条工具。图示估算约 1.029M，窗口 1,048,576。Langfuse 中两种 DeepSeek 模型共 24 次出现服务端 Prompt tokens 超限，样例 1,221,763。 | 该文案来自 [resolveSafeMaxTokens](../../packages/model-runtime/src/utils/resolveSafeMaxTokens.ts) 对整个 JSON 的二次估算。它与客户端逐项估算口径不同，不能据此认定 AIHub 实际拒绝。截图终态已不在该会话当前错误行中。 |
| B，另查反馈账号 | deepseek-v4.1-flash-1214 在 11:25 至 15:10 共 4 条 assumed 32,000 的 TAIL_TOO_LARGE。另有 MiniMax、GLM 合计 4 条 429003。 | 当时本地没有可信容量，当前后台 1M 记录更新时间为 15:52，不能倒推故障时也已发布。429003 是单分钟 1M TPM 限流，不应写作窗口证据或立即重复发送。 |
| C，图 5、6 | 同一会话先报 SUMMARY_FAILED，再报 assumed 32K 的 TAIL_TOO_LARGE，后在 1M 目录下 4 次报 NO_CANDIDATES。最终预检选出 2,144 条，保留 57 至 65 条。另一个会话有 4 次摘要失败。 | [客户端执行器](../../src/store/chat/agents/createAgentExecutors.ts) 两个入口把候选与 UI 已加载页求交。保留尾部超过页面大小时历史全部消失。已有 2,202 条的摘要仍存在 17 处非工具行父子关系与时间邻接不一致。 |
| D，图 3 | 17:24、17:26 的 provider-error 预检均有 1,694 条候选，终态却为 NO_CANDIDATES。一次服务端估算 1,066,853，客户端约 921K。 | 同一路径也影响上游拒绝恢复。较早的 1,113 条摘要成员无版本变化，44 处覆盖顺序与时间排序不同，旧校验会展开。 |
| E，图 2 | glm-5.3-flash 在 Langfuse 有 5 次 300 秒总时限，数据库保留 4 条对应错误，另有两次 qwen3.7-plus 不可用。 | [resilience](../../src/app/(backend)/webapi/chat/%5Bprovider%5D/resilience.ts) 的总计时从发起开始，持续推理也会被截断。一次消息可有多次观测，两种数量不能相加。 |

## 复现基线与验收标准

- 保留当前分支原文，让屏幕只加载最新一页，再让最终预检同时选出旧问答和临时记忆。旧执行器调用 createCompressionGroup 零次。应只提交持久化历史，成功后同时保留最新问题和临时注入。
- 首次静默请求失败，保持窗口可见且无操作。基线经过 60 秒只有一次请求。应保留旧列表并自行恢复，后台发布后能自动更新目录和功能模型。
- 合成长工具返回，在 128K 窗口、8K 输出余量下约 137,504 tokens。工具仍处于当前轮时旧预检返回 TAIL_TOO_LARGE，追加短追问则可压缩。应优先缩短请求中的工具预览，保留原文、问题、调用与结果配对和附件。
- 核对同时间戳、并行工具、重复摘要、切换分支、编辑源文、授权清空、Bridge 暂时失败、服务模型重新分配。测试只使用 masterino-test 现存 Pod。不得把单次通过解释为稳定性提高 100 倍。

## 修复后的行为

| 环节 | 改动 | 可验证结果 |
| --- | --- | --- |
| 管理后台 | 「发现模型」同时拉取已维护目录和上游发现。前台每两分钟重新核对，恢复焦点时可刷新。保留未发现、未核实与下架的区别。 | 发布说明、启用能力和恢复上下架是独立操作。已下架的 ID 可以继续出现在维护表里。 |
| 功能模型 | [ServiceModelAssignments](../../apps/server/src/services/serviceModels/index.ts) 为功能选择器、发布与任务执行提供相同的可用集合。排除重排、图片、嵌入等已知非聊天项、明确不支持文本的项、隐藏和下架项。新聊天 ID 可以先用。主模型不能同时当备用。 | 后台全局发现范围可能大于某个用户的范围。执行时先检查用户能否调用主模型，再检查备用模型。主备都没有授权时不发出摘要调用。此选择未实现任意服务错误后的自动换模型重试。 |
| 个人模型 | 直接数据库实现已从 Masterino 移除。Bridge 返回的空授权集合可清除失效的远端项。模型元数据只补充已获授权的 ID。手动同步和自动绑定使用本次确认的令牌 ID。 | 配置 Bridge 的部署继续使用 Bridge。历史 `db` 模式也须配置 Bridge。应在升级前核对目标环境。网络错误不会被当作空授权。 |
| 前台同步 | 登录后约一秒首次检查，前台每两分钟检查，聚焦、恢复联网和打开面板共用检查入口。成功后 30 秒内合并重复触发，失败后 60 秒再试。目录与功能分配分别携带已知版本，模型显示用同一个列表构建函数。 | 服务端单用户缓存 90 秒，后台发布通过 generation 使旧缓存失效。AIHub 自身改动还受缓存和轮询相位影响，正常前台约为两者之和以内，另加请求耗时。手动刷新和切换账号会使旧请求失效。 |
| 运行时 | 元数据临时不可用时允许回到同一模型的已有能力记录。启用托管目录时，服务端每次派发仍核对授权。绑定 ID 与用户完全匹配但令牌已轮换时，仅在服务端用当前值重新初始化本次运行时。 | 本次请求无需用户手动刷新。没有用旧快照代替授权，也没有向客户端返回令牌。上游拒绝和明确下架仍然生效。 |
| 摘要 | [客户端事务](../../src/store/chat/agents/clientContextCompression.ts) 按本次选中分支与预算候选的交集提交。手动与自动入口共享分块、失败回退和提交。执行前读取摘要型号和它的发布容量，派发时按最新已授权分配选模。 | 分块优先使用摘要窗口，缺失时用同型号快照或 32K 保守分块，留 1,024 tokens 余量。摘要服务若中途切换成更小窗口，仍有被拒绝的可能。 |
| 长历史 | 成功后按已提交边界应用摘要，不用另一份截断的历史列表覆盖当前页。按选中分支的前缀集合、每条源消息的更新版本、前序摘要版本复核，允许同一批工具结果的顺序差异。 | 原文保留。提交过程中编辑过源文会导致提交失败。读到已失效的覆盖记录会展开原文。 |
| 上下文执行 | AIHub 未确认的 32K 不再作为主模型的硬上限。保留软阈值和可信上限。移除 DeepSeek 适配器整段 JSON 的重复估算。当前轮本身过大时，优先在请求副本里缩短未置顶的长工具结果，保留首尾与调用 ID。 | 首次明确拒绝后只重试已缩小的输入。限流不记入上下文证据。原始工具内容仍可查看，但模型可能看不到被省略的中段。纯超长附件、系统提示或不可拆分的用户输入仍可能超限。 |
| 流式超时 | 保留首响应 45 秒，成功响应的流在收到非空数据时重置 120 秒空闲计时，路由最长执行时间声明改为 1,800 秒。 | 模拟连续输出六分钟可完成。代理和供应商自己的时限仍可能提前中断。 |

## 复现与回归结果

- **长会话与分页**。在原用例中令展示页不含任何候选，注入临时记忆。修复前没有调用创建摘要组，修复后只提交分支内的真实消息。集成测试另用 3,000 条同时间戳原文，摘要覆盖前 2,920 条，查询得到一份摘要与末尾 80 条原文，编辑被覆盖的源消息后恢复 3,000 条。并行工具结果用例也通过。
- **分块计算**。对 `800e847d` 与本分支的 [chunkedCompression](../../packages/agent-runtime/src/utils/contextBudget/chunkedCompression.ts) 输入同一组 2,144 条短消息，每条为 `synthetic data ` 重复十次。预算设为 1,047,552，模拟计量器对每次传入的文本长度求和。两版均发起一次模拟摘要。计量调用从 4,288 次降为 2 次，遍历条目从 2,303,727 降为 4,288，约减少 537 倍。这项数字只反映可放入单批的输入计量工作量，不代表网络延迟、模型质量或产品稳定性。
- **长工具轮次**。使用一个系统消息、一条用户指令、助手调用和一个包含十万次 `abc ` 的结果。128K 窗口留 8,192 输出余量。原预检估计 137,504 并拒绝，新请求估计 13,795 并可发送。保留原始 40 万字符、角色和工具 ID。另测首次上游拒绝后只重试一次。
- **发布与并发**。在 `masterino-test` 原 PostgreSQL Pod 中使用专门的临时数据库。保存、发布、历史回滚、并发写入及可用性版本相关的四个集成用例全部通过，随后删除本次临时库。用例含清空表的准备步骤，禁止指向应用库。
- **管理端第一轮实测**。原界面提示每 30 分钟检查。换入第一版测试镜像后，界面显示每 2 分钟，两个开关均已启用。实际点击发现并搜索 `deepseek-v4.1-flash-1214`，结果为「已发现、待完善、未下架、待确认」。功能模型第 3 版主备为 `deepseek-flash` 与 `deepseek-v4-flash`。展开备用框发现图片和重排模型，随后在 `ac74f613` 补上服务端统一筛选。控制台另见字体 CDN 加载警告。
- **真实计量函数计时**。同一工作树内用 Bun 加载基线和改版的分块函数。两者均调用项目的 `chainCompressContext` 和 `countContextTokens`，摘要函数记录发送体的 SHA-256 后立即返回固定文本。用 64 条预热，2,144 条交替跑三轮。基线为 19,492、13,658、33,934 毫秒，改版为 47、43、106 毫秒，中位数约相差 415 倍。六次正文哈希前缀均为 `2898f2d6a887`，请求次数均为 1。运行时机器另有类型检查，数据会受本机负载影响。该测量不包括模型生成、数据库、网络和 UI。
- **核对测试集群授权**。12 月 15 日 18:45 从现有应用 Pod 调用 Bridge 的全局发现与精确令牌模型接口，并在 Masterino 测试库只读事务中核对个人行。全局有 21 个不同 ID，两个测试身份的授权均为其子集。专用账号有 16 个授权、11 行个人记录，7 个授权 ID 尚未落库，2 个已启用记录失去授权。另一测试身份为 21、20、3、2。管理端的「聊天模型 9 个」是个人记录的聊天子集，不能直接与所有类型的授权总数对比。专用账号无功能覆盖，继承全局主备，二者均已获授权。

## 验收记录与后续定位

1. 先按问题发生时间固定用户、会话与原始模型 ID。用 Langfuse 的会话和 trace 关联观察，区别同一消息的多次尝试。数据库中原消息可能已经被重试、编辑或删除。记录观测次数与当前错误行数时分开统计。
2. 桌面端开发者工具 Network 保留记录，筛选 `modelCatalog.check`。核对目录 revision 和功能模型 revision。遇到空集合先区分有效空权限、网络异常、过期缓存、已下架与个人禁用。切换用户不应继承前一账号的模型。
3. 出现超长请求时，从诊断取窗口来源、估算、候选和保留数量。对照 `message.createCompressionGroup`、`modelCatalog.resolveServiceModel`、`webapi/chat/newapi` 和 `message.finalizeCompression`。摘要操作的实际模型以服务端 `managed-service-model` 为准。按 `coverage.ids` 验证版本和选中分支，不打印正文或请求头。
4. 复测使用同一测试账号，保留一条早期标记和末尾问题，在当前页面完全不含被压缩记录时发送问题。记录自动压缩前后是否能继续回答、重载能否复用摘要。单独执行 `/compact` 并中止一次，检查原文与发送框是否可用。
5. 评估下一版本时按版本、模型和窗口来源分组，分别观察每千个长会话的压缩失败数、目录发布到前台可见的时延、摘要后下一条成功率与流中断率。当前没有新版本生产样本，无法推断生产故障率降幅。

## 验证范围

| 检查 | 结果 |
| --- | --- |
| 根项目与管理后台类型检查 | 均通过。干净检出先运行 `bunx next typegen` 以生成管理端引用的 Next.js 环境声明。 |
| 主项目定向回归 | 37 个文件共 906 项通过。覆盖聊天流、消息集成、Agent 执行器、Bridge、目录、功能模型、授权检查、模型列表与手动和自动压缩。 |
| Agent 运行时 | 114 项通过。覆盖分块、尾部保护、工具缩短、拒绝恢复、撤销和循环终止。 |
| 模型运行时 | 177 项通过。原有未提供 owned_by 的提供方检测用例标为 skip，未计入通过数。 |
| 独立 PostgreSQL | 4 项通过，与主项目回归无重复。合计 1,201 项通过，1 项原有跳过。 |
| 格式与静态检查 | git diff --check 通过。ESLint 没有错误，aiAgent/index.ts 原有十六进制数字大小写警告一处。 |

重新运行完整的分块计时脚本，避开类型检查，三轮中位数为 12,643 毫秒与 36 毫秒，相差约 351 倍。首轮和复测的请求正文哈希相同。两组测量分开记录，避免不同负载的样本混用。
