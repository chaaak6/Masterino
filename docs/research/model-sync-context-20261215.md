# 小宗狮模型同步与长会话故障调查

基线为 2026-12-15 的 `800e847d`。从 Masterino 生产库只读事务、Langfuse 的 traces 和 observations、六张现场截图交叉核对。时间为北京时间，统计截至约 18:16。本文用案例代号，工号和会话对应表仅保存在排障人本机。线上没有发起复现请求。

## 对象与边界

| 对象 | 标识与归属 | 作用 |
| --- | --- | --- |
| AIHub 账号、能力、托管令牌 | 上游用户 ID、用户组、精确令牌 ID | Bridge 读组内 enabled abilities，再与开启限制的 model_limits 取交集。禁用用户、失效令牌返回空，归属冲突报错。凭据留在服务端。 |
| Masterino 绑定 | new_api_bindings.user_id → new_api_user_id、managed_token_id | 绑定就绪与可用模型集合是两件事。last_synced_at 不能代表最近一次静默读取时间。 |
| 模型目录 | managed_model_catalog.model_id，草稿、已发布版本、修订历史 | 全局发现是所有启用能力的并集。发布提供展示名、工具支持和对话窗口。系统级隐藏和下架独立于上游发现。 |
| 个人模型和运行投影 | ai_models 的用户、provider、model ID；目录 generation、availabilityVersion、revision | 手动同步会写个人行，静默检查按实时授权生成 DTO。发布容量、人工设置、有效的上游限制和用户启用偏好共同影响最终结果。 |
| 功能模型 | system_configs 的 managed_service_models，global → user，按任务覆盖 | historyCompress 是摘要任务，和当前聊天模型可以不同。主备都要通过同一用户授权；选中摘要模型的容量决定分块上限。 |
| 运行与消息 | 操作 ID、模型快照、topic、thread、父子消息 ID、工具调用 ID | 屏幕分页用来展示，模型运行使用选定分支。系统注入、记忆和附件估算只属于请求，不应作为数据库消息提交。 |
| 摘要 | message_groups、messages.message_group_id、coverage、previousSummaries | 先暂存源 ID 和版本，成功后事务提交摘要及覆盖范围。原文仍可回看，源文修改或切换分支时重新验证。 |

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
