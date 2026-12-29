# ai-bridge

把 PingCode 需求自动推进到本地开发、测试和交付准备的 AI 编排器。

默认流程不会把代码推送到 Codeup，也不会创建合并请求；它在本地隔离 worktree 中完成开发、运行测试并提交到本地 `ai/...` 分支，之后由你自行检查、推送和处理 Codeup。Spec-Driven：每个需求先生成一套开发规范（`requirement.md`、`business-rules.md`、`technical-design.md`、`api-contract.md`、`acceptance-criteria.md`、`test-plan.md`，存放在 `stateDir/specs/<编号>/`；本地配置为项目内 `.ai-bridge/specs/<编号>/`，已被 `.gitignore` 忽略），批准后 Claude 按规范开发。PingCode 的状态更新和结果通过评论回写，不会创建子工作项，也不发计划/规范评论。

项目不依赖第三方 npm 包，只需要 Node.js 20+、Git、Claude Code CLI（`claude`，2.1.259+）和 PingCode 凭据。Codeup OpenAPI 自动交付是可选能力，默认关闭且不需要阿里云凭据。

## 工作流

1. 从配置的 PingCode 项目拉取需求，按状态和负责人过滤。
2. 用需求内容指纹做幂等判断；已完成或等待人工处理的条目不会重复执行。
3. 基于发布解析出的目标分支创建独立只读 worktree 和 `ai/...` 本地分支，不切换或覆盖主工作区。
4. Claude 只开放只读工具（`Read`、`Glob`、`Grep`，无 Bash/Edit/Write）实际检查仓库，通过 `--json-schema` 生成一套经非占位校验的 Spec-Driven 开发规范：`requirement.md`、`business-rules.md`、`technical-design.md`、`api-contract.md`、`acceptance-criteria.md`、`test-plan.md`，写入 `stateDir/specs/<编号>/`，不发布计划评论。
5. 默认进入 `awaiting_approval`，此时不会写代码、运行 setup 或切换 PingCode 为进行中。
6. 你可以根据反馈重新生成规范，或人工编辑经过 Schema 校验的计划；每次修改都会生成新版本并使旧批准失效。
7. 明确批准后，Claude 才在 worktree 中按已批准的规范开发（六份规范文档作为权威依据）；编排器独立执行 `verifyCommands`，失败时把真实失败输出反馈给下一次尝试。
8. 验证通过后提交到本地分支，清理临时 worktree，并保留分支和提交供人工接管。
9. 开启 `externalWrites` 后，自动更新 PingCode 状态并发送实现摘要与测试结果评论。
10. 只有显式开启 `pushBranch` 和 `createMergeRequest` 时，才推送 Codeup 分支并创建合并请求。

自动流程不会自动合并代码，也不会代替人工提交到 Codeup 或确认需求验收。

## 快速开始

仓库中已经放置了一份本地配置 [ai-bridge.config.json](./ai-bridge.config.json)，当前只启用 IWS 项目，并映射本机仓库：

- `iws-web`
- `AdminWorkbench`

该文件被 `.gitignore` 忽略，适合保存个人项目映射。

### 1. 配置 PingCode 和本地仓库

编辑 `ai-bridge.config.json`：

- `pingcode.projects[].id`：PingCode 项目 ID。只保留实际要接入的项目槽位。
- `repository`：该项目对应的本地仓库名，值必须是 `repositories` 中的键。
- `triggerStatuses`：允许自动领取的状态名称或状态 ID，例如 `待处理`、`已确认`。
- `workingStatusId`：开始开发后切换到的 PingCode 状态 ID。
- `typeStatusMap`：按工作项类型 ID 覆盖 `workingStatusId`、`reviewStatusId`、`needsAttentionStatusId` 和 `handoffStatusId`，用于 IWS 中用户故事与缺陷状态不同的情况。
- `handoffStatusId`：本地验证、提交完成后可选切换到的状态；留空则保持当前状态。
- `needsAttentionStatusId`：失败时切换到的状态 ID，可留空。
- `assigneeIds`：只领取指定负责人的需求；空数组表示不按负责人过滤。
- `repositories.<name>.baseBranch`：本地开发分支的基线分支；预填为 `master`，可按团队流程调整。
- `repositories.<name>.setupCommands`：批准后、开发前在隔离 worktree 中执行的准备命令。git worktree 不会带上被 `.gitignore` 忽略的 `node_modules`，可在此硬链接复用主仓库依赖，例如 `cp -al /path/to/repo/node_modules ./node_modules`（生成的是真实目录，仍被 `node_modules/` 规则忽略，不会提交；不要用 `ln -s`，符号链接不匹配 `node_modules/` 规则，会被 `git add -A` 提交）。
- `repositories.<name>.verifyCommands`：独立验证命令；如项目使用自定义测试入口，请替换。

配置中的 `workflow.pushBranch` 和 `workflow.createMergeRequest` 已设为 `false`。`reviewStatusId` 只在额外启用 Codeup MR 时使用。

当前 `workflow.fetchBeforeRun` 已设为 `true`，每轮分支路由前会刷新远端目标分支；如果网络不可用或不想访问远端，可以改为 `false`。

### 2. 配置 PingCode 凭据

推荐在项目目录创建被 `.gitignore` 忽略的 `.env`，不要把密钥写入配置文件或聊天：

```dotenv
# /Users/rhw/Documents/workspace/github/ai-bridge/.env
PINGCODE_ACCESS_TOKEN=你的个人访问令牌

# 如果使用企业应用客户端凭据，改用下面两行：
# PINGCODE_CLIENT_ID=你的 Client ID
# PINGCODE_CLIENT_SECRET=你的 Client Secret
```

建议执行 `chmod 600 .env`。进程环境变量会覆盖 `.env`；也可以用顶层配置 `envFile` 指定其他文件，或设为 `false` 禁用。个人访问令牌至少需要 `pcp:read:pjm:project`、`pcp:read:pjm:workitem` 和 `pcp:write:pjm:workitem`。

默认交付模式不需要 `ALIYUN_ACCESS_KEY_ID`、`ALIYUN_ACCESS_KEY_SECRET` 或 Codeup 仓库 ID。Claude Code CLI 本身应已可用：用 `claude` 登录过订阅账号，或配置了 `ANTHROPIC_API_KEY`、`CLAUDE_CODE_OAUTH_TOKEN` 等认证变量。

### 3. 先把 PingCode 打通

```bash
# 验证令牌并列出可见项目
node bin/ai-bridge.js pingcode test --config ai-bridge.config.json
node bin/ai-bridge.js pingcode projects --config ai-bridge.config.json

# 查看项目的工作项类型，以及每种类型可用的状态 ID
node bin/ai-bridge.js pingcode inspect --project "项目名称或 ID" --config ai-bridge.config.json
```

`inspect` 会输出项目 ID、工作项类型、优先级，以及每个工作项类型的状态 ID。确认名称后自动写入配置：

```bash
node bin/ai-bridge.js pingcode configure --config ai-bridge.config.json \
  --project "项目名称或 ID" \
  --repository iws-web \
  --requirement-type "需求" \
  --trigger "待处理,已确认" \
  --working "处理中" \
  --attention "已阻塞" \
  --exclude-priority "较低,最低" \
  --prune-placeholders \
  --write
```

名称只是示例，必须使用 `inspect` 显示的真实名称或 ID；没有失败状态时可省略 `--attention`。提供 `--assignee "用户ID"` 时只领取指定负责人；未提供且令牌有个人信息读取权限时，会自动使用当前用户 ID。`--exclude-priority` 可排除指定优先级。`--prune-placeholders` 会移除尚未配置的占位项目槽位，之后可继续对其他仓库运行 `configure` 追加项目。

### 4. 检查配置

```bash
node bin/ai-bridge.js doctor --config ai-bridge.config.json
```

`doctor` 会检查 Node、Claude Code CLI（含版本是否满足 2.1.259+）、PingCode 凭据、仓库路径、Git 基线分支和验证命令。它不会修改项目或调用远端写接口。

### 5. 先安全试跑

```bash
# 只拉取并显示需求，不进入开发
node bin/ai-bridge.js sync --config ai-bridge.config.json

# 查看本轮会处理哪些需求
node bin/ai-bridge.js run --dry-run --config ai-bridge.config.json

# 只生成开发规范（6 份 md + 结构化计划）并停在 awaiting_approval，不改代码
node bin/ai-bridge.js plan IWS-1977 --config ai-bridge.config.json
node bin/ai-bridge.js plan show IWS-1977   # 打印规范全文；文件在 .ai-bridge/specs/IWS-1977/

# 如果不符合想法，按反馈生成 v2；也可以用 plan edit 手工编辑并校验
node bin/ai-bridge.js plan revise IWS-1977 --feedback "只改报告编辑页，不新增依赖，并补充回归测试"

# 只有明确批准后才允许开发
node bin/ai-bridge.js plan approve IWS-1977 --plan-version 2
node bin/ai-bridge.js run --item IWS-1977 --no-external-writes

node bin/ai-bridge.js status
```

本地模式完成后，仓库中会保留一个 `ai/...` 分支和本地提交，主工作区保持原样。你可以人工 review 后自行 checkout、cherry-pick 或推送。

### 6. 开启 PingCode 自动回写

确认试跑结果后，将 `workflow.externalWrites` 改为 `true`，或单次使用 `--external-writes`：

```bash
node bin/ai-bridge.js run --config ai-bridge.config.json --external-writes
node bin/ai-bridge.js run --config ai-bridge.config.json --watch
```

在该模式下，工具会发送【执行方案】交付评论（失败时发送失败原因评论）并更新状态；不会发计划/规范评论，不会创建 PingCode 子工作项，也不会推送 Codeup、创建 MR 或要求 Codeup 凭据。

`--watch` 默认每 60 秒执行一轮，每轮默认最多处理一个需求。按 `Ctrl+C` 会等待当前步骤结束后退出，不会强制杀死正在执行的 Claude 或测试。

## 可选：自动推送 Codeup 和创建 MR

如果以后希望工具代为提交到 Codeup，再显式开启：

```json
{
  "codeup": {
    "endpoint": "devops.cn-hangzhou.aliyuncs.com",
    "regionId": "cn-hangzhou",
    "apiVersion": "2021-06-25",
    "accessKeyId": "${ALIYUN_ACCESS_KEY_ID}",
    "accessKeySecret": "${ALIYUN_ACCESS_KEY_SECRET}",
    "organizationId": "${ALIYUN_ORGANIZATION_ID}"
  },
  "repositories": {
    "iws-web": {
      "codeupRepositoryId": "你的 Codeup 数字仓库 ID",
      "codeupProjectId": "同一仓库的数字项目 ID"
    }
  },
  "workflow": {
    "pushBranch": true,
    "createMergeRequest": true
  }
}
```

同时为对应项目设置 `reviewStatusId`，并配置阿里云 AccessKey。启用后才会推送分支、创建 MR 和把需求切换到评审状态。

## 命令

| 命令 | 作用 |
| --- | --- |
| `init` | 为当前仓库生成基础配置 |
| `pingcode test` | 验证 PingCode 令牌和项目读取权限 |
| `pingcode projects` | 列出可见 PingCode 项目 |
| `pingcode inspect` | 查看项目的工作项类型和状态 ID |
| `pingcode configure` | 将项目、仓库、类型和状态 ID 自动写入配置 |
| `plan` | 只生成开发规范（6 份 md 写入 `stateDir/specs/<编号>/`）和结构化计划，停在 `awaiting_approval` |
| `plan show` | 查看当前或历史计划版本、规范全文、任务、反馈和批准状态 |
| `plan revise` | 根据自然语言反馈重新生成规范并递增版本 |
| `plan edit` | 用编辑器或 `--file` 修改规范化计划 JSON（含 6 份规范），经 Schema 校验后生成新版本 |
| `plan approve` | 批准指定计划版本；绑定计划哈希、需求指纹、仓库和目标分支 |
| `doctor` | 离线检查配置、工具、仓库和基线分支 |
| `sync` | 拉取 PingCode 需求并写入本地状态 |
| `run --dry-run` | 只展示符合条件的需求 |
| `run` | 执行一轮本地开发、测试和可选的 PingCode 回写 |
| `run --watch` | 持续轮询并自动处理需求 |
| `status` | 查看本地状态、分支、提交和最近错误 |
| `demo` | 用临时 Git 仓库跑通默认本地交付；加 `--codeup` 时验证可选 Codeup 路径 |

常用参数：

- `--item ID_OR_CODE`：只处理指定需求。
- `--limit N`：覆盖本轮最大处理数量。
- `--no-external-writes`：禁止回写 PingCode，只保留本地分支和提交。
- `--external-writes`：临时启用 PingCode 回写及可选的外部交付。
- `--retry`：重试处于 `needs_attention` 的需求，并重置未提交阶段的尝试次数。
- `--force`：即使需求已完成也重新执行。
- `--interval MS`：设置 `--watch` 的轮询间隔。
- `--json`：用于 `doctor` 或 `status` 的机器可读输出。
- `--log-level debug|info|warn|error|silent`：控制日志级别。

## 状态与故障恢复

状态目录由 `stateDir` 指定（默认 `~/.ai-bridge`；本仓库配置为项目内相对路径 `.ai-bridge`，已被 `.gitignore` 忽略）：

- `state.json`：需求阶段、本地计划与任务拆分、本地分支、提交、测试结果和事件历史。
- `specs/<编号>/`：每个需求的开发规范（`requirement.md`、`business-rules.md`、`technical-design.md`、`api-contract.md`、`acceptance-criteria.md`、`test-plan.md`），随计划版本覆盖。
- `runs/`：每个需求的提示词、Claude 输出日志、结构化结果和测试日志。
- `worktrees/`：隔离开发目录。成功后默认清理，失败时保留用于排查。

关键行为：

- 成功后临时 worktree 会被清理，本地 `ai/...` 分支和提交会保留在目标仓库中。
- 每个需求处理期间持有 `stateDir/locks/` 下的进程锁；`run --watch` 与手动 `run`/`plan` 并发时，第二个进程会报 “another ai-bridge process is already working on this item”，不会重复执行同一条需求。
- `requirePlanApproval` 默认为 `true`；未批准、反馈修订中或批准已失效的工作项不会被 `run --watch` 自动领取。
- 计划修订会保存历史版本；若已有未提交修改或旧提交，旧 worktree 会保留，修订后的计划使用新的隔离 worktree。
- 批准后如果 PingCode 标题、描述、优先级、发布、仓库或目标分支发生变化，批准自动失效并回到 `awaiting_approval`。
- 失败时 worktree 会保留，状态转为 `needs_attention`；修复配置或代码后可 `--retry` 继续。
- 需求标题、描述或类型变化会产生新指纹，自动进入下一轮；纯状态变化不会误触发重跑。
- 测试失败最多重试 `workflow.maxAttempts` 次；每次都会把实际失败输出交给 Claude。
- Claude 报告 `blocked`、测试持续失败或 PingCode 接口失败时，默认不再自动领取，直到 `--retry` 或需求内容变化。
- 交付评论和失败评论的哈希都会持久化，避免续跑时重复发送。
- 可选 Codeup 模式还支持复用已存在的开放 MR，应对“远端已创建但本地保存前中断”的情况。

## 工作项文本路由

不修改 PingCode 表单配置时，在工作项描述最顶部加入固定文本块：

```text
【AI路由】
AI已就绪：是
代码库：iws-web
功能模块：report-editor
目标分支：自动
```

字段说明：

- `AI已就绪`：必须为 `是`；缺失或为 `否` 时不会进入自动化。
- `代码库`：必须精确对应配置中的仓库键，例如 `iws-web` 或 `AdminWorkbench`。
- `功能模块`：统一模块名，用于缩小代码搜索范围。
- `目标分支`：写 `自动` 时从关联发布的末尾后缀匹配分支；无法唯一匹配时写完整分支名。
- `相关路径`：可选，逗号分隔的建议代码路径。

解析兼容中英文冒号及 `ai_ready`、`repo`、`module`、`target_branch` 等英文键。发布后缀只在目标仓库中存在唯一匹配分支时自动采用，否则工作项会被跳过，不会猜测仓库或分支。

## 适配器配置

### PingCode

默认使用以下可覆盖的路径和字段：

- 基址：`https://open.pingcode.com`
- 获取 token：`GET /v2/auth/token?grant_type=client_credentials`
- 查询项目：`GET /v2/pjm/projects`
- 查询工作项类型：`GET /v2/pjm/workitem/workitem_types?project_id=...`
- 查询可用状态：`GET /v2/pjm/workitem/workitem_states?project_id=...&workitem_type_id=...`
- 查询优先级：`GET /v2/pjm/workitem/workitem_priorities?project_id=...`
- 查询发布：`GET /v2/pjm/releases?project_id=...`
- 查询当前用户：`GET /v2/myself`
- 查询需求：`GET /v2/pjm/workitems`（`project_id`、`page_index` 从 0 开始、`page_size`）
- 更新状态：`PATCH /v2/pjm/workitems/{workitem_id}`
- 创建评论：`POST /v2/comments`（包含 `principal_type=workitem`、`principal_id`、`content`）
- 状态字段：`state_id`
- 父需求字段：`parent_id`
- 评论字段：`content`

PingCode 不同租户或开放平台版本的路径、字段若有差异，可在 `pingcode.endpoints`、`pagination` 和每个项目的 `statusField`、`statusUpdateMethod`、`commentField` 中覆盖，不需要改源码。

### 可选 Codeup API

仅在启用 `pushBranch` 和 `createMergeRequest` 时使用，基于阿里云云效 DevOps OpenAPI `2021-06-25` 和 `ACS3-HMAC-SHA256` 签名：

- 创建合并请求：`POST /api/v4/projects/{repositoryId}/merge_requests`
- 查询合并请求：`GET /api/v4/projects/merge_requests/advanced_search`
- 创建分支：`POST /repository/{repositoryId}/branches`
- 查询仓库：`GET /repository/list`

默认 endpoint 是 `devops.cn-hangzhou.aliyuncs.com`，可在 `codeup.endpoint` 和 `codeup.operations` 中覆盖。`CreateMergeRequest` 需要数字仓库/项目 ID，并会自动在请求体加入 `sourceProjectId` 和 `targetProjectId`；同时支持 `codeup.securityToken`（或对应配置）使用 STS 临时凭据。

### Claude Code CLI

`runner.type` 为 `claude`，默认执行 `claude` 命令（可用 `runner.command` 覆盖）。每个阶段以 `claude --print --output-format json --json-schema <schema>` 运行：读取 `schemas/plan.schema.json` 或 `schemas/development.schema.json`，去掉 `$schema` 后作为 schema 传入，再从 stdout 的 JSON 结果信封中读取 `structured_output` 并写入 `runs/` 下的 `*.result.json`。`is_error`、`error_max_structured_output_retries` 等失败会带上信封里的原因。

固定参数：

- `--no-session-persistence`、`--permission-prompts none`、`--strict-mcp-config`、`--setting-sources user`：不落盘会话、无人值守时拒绝需要确认的工具调用、不加载仓库级 MCP 与设置。
- 计划阶段：`--tools "Read,Glob,Grep"`，不提供 Bash/Edit/Write。
- 开发阶段：`--permission-mode acceptEdits --tools "Bash,Read,Edit,Write,Glob,Grep" --allowedTools "Bash"`；默认还会通过 `--settings` 内联开启 Claude Code 的 Bash 沙箱（`sandbox.enabled=true`、`allowUnsandboxedCommands=false`），Bash 只能写当前 worktree 和临时目录，网络默认被拒（可在 `~/.claude/settings.json` 的 `sandbox.network.allowedDomains` 放行）；把 `runner.sandbox` 设为 `false` 可关闭。
- 预算与轮次：`runner.maxTurns`（默认 150，传 `--max-turns`）、`runner.maxBudgetUsd`（默认 0 表示不限制，>0 时传 `--max-budget-usd`）、`runner.timeoutMs`。
- 其他可选：`runner.model`、`runner.effort`（如 `high`）、`runner.extraArgs`。

需要 Claude Code CLI 2.1.259 及以上（`--permission-prompts`），`doctor` 会对过旧的版本给出警告。认证沿用 Claude Code 自身登录状态，或环境变量 `ANTHROPIC_API_KEY`、`CLAUDE_CODE_OAUTH_TOKEN`。

## 安全边界

- 默认 `externalWrites` 为 `false`、`requirePlanApproval` 为 `true`，`pushBranch` 和 `createMergeRequest` 为 `false`。
- 默认模式不读取阿里云密钥、不调用 Codeup 写接口、不向 Codeup 推送任何分支。
- 子进程默认移除名称包含 `TOKEN`、`SECRET`、`PASSWORD`、`ACCESS_KEY` 等敏感环境变量；Claude 子进程仅保留模型提供商的认证变量（如 `ANTHROPIC_*`、`CLAUDE_*`）。
- 日志会脱敏 Bearer token、密码、密钥字段和配置中的已知密钥。
- Claude 计划阶段只开放只读工具（`Read`、`Glob`、`Grep`）；开发阶段用 `--permission-mode acceptEdits`、`--allowedTools Bash` 和 `--tools` 在隔离 worktree 中编辑并运行测试，默认通过 `--settings` 开启 Claude Code 的 Bash 沙箱（写入限于当前 worktree 与临时目录，网络默认拒绝，并禁止未沙箱重试）；`--strict-mcp-config` 与 `--setting-sources user` 屏蔽仓库级 MCP 和设置。提示词禁止其自行提交、推送或调用平台，本地提交由编排器在测试通过后完成。
- 不会自动合并 MR。

## 开发与验证

```bash
npm test          # 53 项单元/集成测试
npm run demo      # 默认本地交接路径：本地分支、测试、PingCode 回写，不推送 Codeup
node bin/ai-bridge.js demo --codeup  # 可选 Codeup 推送/MR 路径
npm run check     # 语法检查 + 测试
```

目录结构：

```text
bin/ai-bridge.js           CLI 入口
src/config.js              配置加载、环境变量展开、校验
src/pingcode.js            PingCode API 与需求规范化
src/pingcode-onboarding.js PingCode 项目/类型/状态发现与配置写入
src/routing.js             工作项文本路由和发布分支匹配
src/agent.js               Claude 提示词、执行与结构化输出
src/comments.js            交付评论、失败评论与 MR 描述的渲染
src/spec.js                开发规范（spec）文件写入
src/git.js                 worktree、提交、推送
src/workflow.js            状态机、重试、回写与幂等
src/state.js               原子状态存储与进程锁
src/codeup.js              可选的 Codeup API
src/alibaba-signature.js   可选的 ACS3 请求签名
schemas/                   配置和 AI 输出 JSON Schema
```

已联网核对 PingCode 官方 REST API 文档、阿里云云效 SDK `5.0.3` 与官方 `openapi-core`：当前个人令牌已通过真实认证和 IWS 读取验证，并已开启 `pcp:read:account:personal` 与 `pcp:write:pjm:workitem`。Codeup 区域端点返回结构化 `InvalidAccessKeyId.NotFound`，ACS3 签名与官方实现逐字节一致。真实开发与 PingCode 写入尚未执行；补好工作项 `【AI路由】` 后先运行 `plan`、审阅修订并 `plan approve`，再执行本地试跑。
