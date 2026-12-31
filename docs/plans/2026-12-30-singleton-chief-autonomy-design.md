Status: ready-for-agent

# 全局唯一 Chief 高自主调度与分层审批设计方案

- **日期**：2026-12-30
- **基线版本**：`dk-dsh-bots v0.0.138`
- **状态**：架构已对齐定稿，待确认后分批实施（本文档不涉及源码改动）

## Problem Statement

用户希望以智能自助化的方式使用 Bot 团队。用户向 Chief 下达目标后离开屏幕，团队应当自主协作完成任务。系统只应在真正不可逆或高风险的节点停下来等待人工拍板。

现有系统在以下四个方面阻碍这一目标：

1. **Chief 自身执行重操作导致频繁弹卡**：Chief 同时持有文件写入、本地 Shell 命令与浏览器操控工具。Chief 跨出默认工作目录查改文件或执行非常规命令时，会触发沙箱与动作审批卡。重执行任务也会阻塞主对话的实时响应。
2. **组队与配权步步需要人工确认**：Chief 新建或调整普通 Bot 时，只要绑定团队默认目录之外的本机项目目录，或者挂载用户在全局已启用的工具、技能与 MCP 服务，系统就会弹出目录审批卡或配置确认卡。用户必须逐张点击批准。
3. **执行层缺少高自主穿透与常规网页松绑**：系统对所有 Bot 禁用免审全开档位，最高仅允许「代我审查」。历史存档中未显式设置权限的 Chief 会退回每次询问的「工作区」档。常规浏览器自动化点击被一刀切归入每次人工必批。普通 Bot 在用户未盯屏期间会频繁挂起。
4. **多主 Bot 导致最高调度权不唯一**：系统允许同时将多个 Bot 设为主 Bot。这导致全局调度入口、权限统管基准和职责边界分散。

## Solution

本方案借鉴 MiniMax Code Bunny「主控只调度不堵车、派单配权零拦截、高权限档位向下穿透、严守人工硬红线」的设计原则。系统建立**全局唯一锁死 Chief + 普通 Bot 执行层 + 四条硬红线兜底**的分层自主模型。

| 决策项 | 锁定结论 | 用户可见效果与边界 |
| :--- | :--- | :--- |
| **Chief 身份模型** | 全局唯一且身份锁死 | 团队始终仅保留 1 个内置 Chief。Chief 固定置顶、不可删除、不可替换为其他 Bot。用户仍可修改 Chief 的名称、标签、头像、模型、思考强度与指令。界面移除一切设为主 Bot 开关。 |
| **Chief 主窗口职责与工具面** | 只调度不堵车 | 系统硬性移除 Chief 的文件写入、本地 Shell 命令与浏览器操控工具。Chief 保留跨本机项目目录免卡只读查看、联网搜索抓取与团队及群组调度能力。所有改文件、跑命令与操作网页的工作一律委派给普通 Bot。 |
| **无现成专员时的执行落点** | 统一走创建与复用普通 Bot | 系统不另造隐藏的临时后台会话。缺少对口成员时，Chief 可直接创建普通 Bot 并派单。零散杂活优先复用已有的通用执行类普通 Bot，避免侧边栏重复建人。 |
| **组队与能力分配授权** | 团队已启用能力池对 Chief 全通，配权零弹窗 | 用户在全局「设置 → 工具 → 能力」已启用且已批准的能力，以及本机常规项目目录，Chief 在新建或更新普通 Bot 与群组时可直接分配生效。系统不再弹出目录审批卡或配置确认卡。普通 Bot 中途缺目录或已启用能力时，也可向 Chief 汇报并由 Chief 直接补配续跑。 |
| **权限档位与委派链穿透** | 默认「代我审查」，Chief 独占开放「始终允许」 | Chief 默认开启「代我审查」。仅 Chief 权限菜单提供「始终允许」档。Chief 发起的内部委派任务在执行期间自动继承 Chief 当前档位。项目内读写、本地测试命令与常规网页浏览点击静默放行。显式设为「只读」的普通 Bot 与对外开放入口会话不继承提权。 |
| **人工审批终审边界** | 严守 4 条不可豁免的硬红线 | 四类红线包括：破坏性删除与受保护路径写入、对外发布与远端共享状态变更、账号身份与保险箱密钥、未批准外部扩展与持久化自动执行。无论由谁发起，即便处于「始终允许」档，触碰硬红线一律弹出审批卡等待用户本人确认。 |

```mermaid
flowchart TD
  U["用户下达目标后离开屏幕"] --> C["唯一 Chief (仅只读查看、联网检索与调度)"]
  C -->|"免卡创建或复用、直配项目目录与已启用能力"| W["普通 Bot (执行改文件、跑命令、常规网页操作)"]
  W --> G{"前置硬红线守卫"}
  G -->|"命中 4 条硬红线"| HUMAN["强制挂起并弹出收件箱审批卡 (仅用户可决)"]
  G -->|"未命中硬红线"| P{"有效权限判定"}
  P -->|"继承 Chief 的「始终允许」档"| ALLOW["静默放行并继续执行"]
  P -->|"「代我审查」且低中风险 (含常规网页操作)"| ALLOW
  P -->|"缺少本机项目目录或已启用能力"| SUP["回传 Chief 校验目标并直接补配续跑"]
  SUP --> W
  P -->|"风控证据不全、超时或模型不可用"| HUMAN
```

## User Stories

1. As a DK Bots user, I want Chief to be the single locked coordinator fixed at the top of the sidebar, so that I always have one unambiguous entry point to command my Bot team without role confusion.
2. As a DK Bots user, I want Chief's main chat to delegate all file edits, shell commands, and browser operations to ordinary Bots while keeping fast cross-project read-only lookup, so that my main conversation with Chief never blocks on heavy execution or pops execution approval cards.
3. As a DK Bots user, I want to manually create ordinary Bots in the UI and also allow Chief to create or reuse ordinary Bots when no fitting specialist exists, so that new tasks always have an executor without cluttering the UI with multi-Chief toggles or hidden session concepts.
4. As a DK Bots user, I want Chief to directly assign local project directories and globally enabled capabilities when creating or updating ordinary Bots and groups without confirmation popups, so that team assembly runs unattended after I give a goal.
5. As a DK Bots user, I want Chief to default to automatic risk review and offer an "Always allow" permission mode that internal delegated tasks inherit automatically, so that routine coding, testing, and local verification complete while I am away from the screen.
6. As a DK Bots user, I want an ordinary Bot that discovers a missing local project directory or globally enabled capability mid-task to request supplementation from Chief and continue automatically, so that routine scope gaps do not stall waiting for me.
7. As a DK Bots user, I want routine browser navigation and local UI interactions by ordinary Bots to proceed without per-click manual approval while login, credential entry, and payment actions still pause for me, so that automated web research and UI checks run smoothly without risking account or financial safety.
8. As a DK Bots user, I want the 4 hard red lines (destructive deletions and protected path writes, remote pushes and external publishing/messaging, credentials and vault secrets, unapproved external extensions and persistent scheduled scripts) to always pause on my inbox approval card even under "Always allow", so that irreversible or external side effects remain strictly under my personal control.
9. As a DK Bots administrator exposing entry Bots externally, I want external sessions to remain isolated from Chief and never inherit Chief's elevated permission mode, so that external callers cannot escalate privileges through Chief.

## Implementation Decisions

### 1. 核心改造必要性与通用边界

1. **现有机制缺口**：单靠 Bot 配置、提示词或共享 Skill 无法硬性拦截主 Bot 的文件写入、Shell 命令与浏览器调用。现有配置层也无法免除主 Bot 为普通 Bot 绑定外部项目目录与挂载能力时的宿主审批卡。现有机制无法将主 Bot 的高自主权限档位沿内部委派链安全注入被委派会话。
2. **去掉业务名后的核心通用保证**：
   - 团队主控身份全局唯一且不可篡改。
   - 主控仅在「用户全局已启用且已批准的能力集合 + 非受保护的本机真实项目目录」上限内行使免卡调配权，严禁突破全局准入池自我提权。
   - 免审档位的自动放行始终置于 4 条硬红线确定性前置守卫之后。
   - 一切由 Chief 直接执行的配权变更与自动风控裁决均写入可追溯审计记录。
3. **未启用或独立使用场景的影响**：普通 Bot 在单聊中被用户直接调用且未经过 Chief 委派时，保持其自身配置的权限预设。用户显式设为「只读」的普通 Bot 在任何委派下仍保持只读沙箱。对外开放入口会话保持既有禁调 Chief 硬护栏与桌面端审批落点不变。

### 2. 唯一 Chief 身份模型与存档收敛（名册、存储与客户端界面模块）

- **状态不变量**：团队名册有且仅有 1 个 Chief。冷启动团队不存在 Chief 时，宿主自动创建唯一内置 Chief。
- **历史存档收敛**：加载历史存档时若存在多个主 Bot，存储模块仅保留排序首位的有效主 Bot 作为唯一 Chief。其余主 Bot 自动移出主 Bot 列表并降为普通 Bot。降级必须保留其既有会话、目录、已获授能力与群组管理员归属，并清理未发出的主 Bot 专属欢迎状态。
- **写接口锁死**：非冷启动引导的创建 Bot 请求若携带主 Bot 标志，名册模块必须拒绝。宿主移除并拒绝主 Bot 身份升降级与替换动作。宿主禁止删除 Chief。复制 Chief 时产出的新实例强制归为普通 Bot，恢复普通 Bot 默认工具范围与默认「代我审查」预设。
- **客户端界面收敛**：新建 Bot 表单移除「主 Bot」开关。侧边栏右键菜单移除「设为主 Bot」与「取消主 Bot」项。Bot 详情设置页移除主 Bot 切换开关与管理跳转按钮，仅保留静态主 Bot 身份徽标。全局设置页移除多主 Bot 选择区与首选磁贴配置。

### 3. Chief 工具面硬裁剪与跨本机项目只读直通（工具访问策略、文件边界、私有 Worker 与提示词模块）

- **执行层硬屏蔽**：工具访问策略模块在「工具可见性过滤」与「工具执行前守卫」双层同时对唯一 Chief 禁用以下能力：
  - 所有文件写入、文本替换、补丁修改工具及文档写转换工具。
  - 本地 Shell 命令与保险箱 Shell 工具。
  - 浏览器操控与桌面控制工具。
  - 写入模式的私有 Worker（仅允许只读模式，或统一通过普通 Bot 委派执行）。
- **保留的 Chief 能力**：Chief 保留只读文件与目录查看工具（读文本、读图、文档渲染预览、文件名匹配、内容搜索、本机目录浏览）。Chief 保留联网搜索与只读网页抓取。Chief 保留自身与群组会话历史检索、结构化展示视图与用户提问卡。Chief 保留全部团队、群组、目标、委派、能力调配与团队记忆治理工具。
- **跨本机项目只读边界**：文件边界模块对唯一 Chief 的只读文件工具放开本机常规目录读取，涵盖宿主工作区注册表已登记项目与用户主目录下的常规工程目录。Chief 读取这些目录时无需预先添加附加目录，也不触发目录审批卡。文件边界模块必须继续硬性拒绝 Chief 访问宿主运行数据根目录（DSH 与 Bots 内部数据区）以及系统敏感凭据路径（SSH、云厂商、容器与包管理凭据目录、私钥证书文件及非示例环境变量密钥文件）。
- **提示词收敛**：主 Bot 系统规则删除「团队可有多个主 Bot」与「小修改亲手直接改」的指引。新规则要求 Chief 最多做 1 至 2 轮只读探查以核实上下文。凡需写文件、跑命令、测试验证或操作浏览器，Chief 必须委派给普通 Bot。团队缺少匹配成员时，Chief 创建职责对应的普通 Bot，零散杂活优先复用已有通用执行成员。

### 4. Chief 免卡组队、项目目录绑定与已启用能力直配（团队治理工具、目录模块与能力授权模块）

- **团队已启用能力池定义**：该集合包含全局能力库中已启用（非全局暂停或禁用）且已完成源信任批准的宿主工具、技能、MCP 服务与共享能力包。除第 3 节硬裁剪的重执行与浏览器操控工具外，团队已启用能力池对 Chief 默认可见。系统对 Chief 关闭「缺能力就发起配置确认卡」的提示词引导与工具路径。
- **普通 Bot 免卡创建与更新契约**：唯一 Chief 创建普通 Bot、更新普通 Bot 或更新群组时，可直接传入工作目录、附加目录与团队已启用能力池内的能力标识。宿主跳过人工目录审批卡与配置确认卡并立即持久化生效，同时强制执行以下校验：
  - **目录准入**：路径必须解析为本机真实存在的目录。路径不得指向文件系统根目录、用户家目录本身、宿主运行数据根目录或系统敏感凭据目录。
  - **能力准入**：仅接受团队已启用能力池成员。凡涉及全局已禁用项、未批准源摘要的本地 stdio MCP、新建或修改外部 MCP 连接定义或保险箱密钥授权，宿主必须拒绝免卡直配并继续走既有人工确认卡。
  - **中途缺口补配**：普通 Bot 在任务执行期发现缺少其他本机项目目录或团队已启用能力时，通过委派追问向 Chief 说明原因。Chief 校验请求与当前委派目标一致后，直接为其补配并唤醒续跑。所有直配与补配变更同步写入配置审计记录。

### 5. Chief「始终允许」档位与内部委派链权限继承（权限预设与协调上下文模块）

- **Chief 默认与可选档位**：唯一 Chief 默认权限预设为「代我审查」。历史存档中未定义权限的 Chief 在加载时自动迁移为「代我审查」。仅唯一 Chief 的权限目录额外暴露「始终允许」高自主档位。普通 Bot 与群组自身的静态权限选择器仍只提供「只读」「工作区」「代我审查」三档。
- **委派期有效权限解析（原型契约）**：

```text
resolveEffectivePermission(session, targetBot, room, delegationChain):
  1. 若 session 属于外部开放入口会话或其子孙委派链：
       返回 targetBot 自身静态预设（严禁继承 Chief，隔离外部调用）
  2. 若 room 或 targetBot 显式配置为「只读」：
       返回「只读」（严禁委派隐式提权写盘）
  3. 若 delegationChain 可通过协调库开放工作记录完整溯源至唯一 Chief（含多跳内部子委派）：
       返回 Chief 当前权限档位（「代我审查」或「始终允许」）
       并在该任务已授权的工作目录与附加目录内免除「跨团队默认目录强制转人工」的降级限制
       （溯源断链、父记录缺失或会话已归档时 fail-closed，退回步骤 4）
  4. 其余情况（用户在普通 Bot 单聊直接发起的独立任务）：
       按 targetBot 自身预设运行（默认「代我审查」）
       非外部会话因跨本机常规项目目录或能力缺口触发非红线阻塞时，
       允许转由 Chief 依据该单聊中已验证的用户授权原话核准常规项目目录或已启用能力
       （超时或模型不可用时安全回退至桌面收件箱人工审批卡）
```

### 6. 常规浏览器分级松绑与四条不可豁免硬红线（前置安全守卫与自动审批模块）

- **常规浏览器操作分级**：自动审批模块移除对所有浏览器工具的一刀切人工必批限制。普通页面浏览、检索、本地开发站点点击与非敏感表单操作在「代我审查」（低中风险）与「始终允许」档位下自动放行。凡命中登录鉴权界面、密码/验证码/密钥输入、支付结算动作、外部站点公开发布或外发，或者浏览器动作证据不完整导致无法判定目标安全性时，系统一律升级为硬红线并强制人工审批。
- **四条硬红线（Bypass-Immune，优先级高于「始终允许」与自动风控放行）**：
  1. **破坏性删除与受保护路径写入**：包含文件或目录删除命令与工具操作、Git 分支强制删除与未跟踪文件清理，以及对系统敏感凭据路径与宿主运行数据区的写入或权限篡改。删根与删家目录直接执行确定性硬拒绝。
  2. **对外发布与远端共享状态变更**：包含远端代码推送、向主干保护分支合入、创建或合并远端 PR/MR、通过连接器或网络命令向外发送 IM/邮件/Webhook 消息、包发布与公网生产部署。
  3. **账号身份与保险箱密钥**：包含请求密钥、为 Bot 新增保险箱密钥访问权、动作参数或脚本中携带已注册密钥材料，以及浏览器或终端内的登录、验证码、密码与支付操作。
  4. **未批准外部扩展与持久化自动执行**：包含新建或修改共享 MCP 服务的可执行命令或远端地址、全局插件安装/启停/卸载，以及创建或修改宿主持久化定时脚本。
- **拦截执行机制**：在工具执行与沙箱提权入口，前置安全守卫必须先执行硬红线确定性检测。一旦命中，即使会话处于继承自 Chief 的「始终允许」状态，宿主也必须强制创建本地人工待决审批卡并挂起执行。宿主严禁静默跳过拦截，并在审批审计列表中记录具体红线原因码。

## Testing Decisions

好测试只验证用户、客户端与 Bot 可观察的外部行为契约。断言范围覆盖名册返回结构、工具列表可见性、工具调用结果或拒绝错误、是否产生待决人工审批卡、文件与状态落盘结果以及审批审计记录。测试不耦合内部私有函数拆分或提示词字面常量。

核心测试边界覆盖以下五组场景：

1. **唯一 Chief 锁死与存档收敛**：验证冷启动生成唯一内置 Chief。验证非引导创建主 Bot、升降级主 Bot、替换主 Bot 与删除 Chief 均被拒绝。验证复制 Chief 产出普通 Bot。验证多主 Bot 旧存档加载后仅保留首位为唯一 Chief，其余降级后保留既有会话、目录、能力与群组管理员归属。
2. **Chief 工具面裁剪与只读边界**：验证 Chief 工具列表中不可见文件写入、Shell 命令、浏览器操控与写入模式私有 Worker 工具，直接调用也必须被拒绝。验证未配置额外目录的 Chief 可免卡只读访问本机常规项目目录。验证 Chief 读取宿主运行数据根目录与系统敏感凭据路径仍被拦截。
3. **免卡组队与能力准入上限**：验证 Chief 创建或更新普通 Bot 与群组时，绑定合法本机项目目录与团队已启用能力池成员直接生效且不弹审批卡，并写入配置审计记录。验证全局禁用项、未批准源摘要的本地 stdio MCP、根目录/家目录/敏感目录及保险箱密钥授权仍被拦截或转为人工审批卡。验证普通 Bot 中途追问缺口后 Chief 可直接补配并唤醒续跑。
4. **权限档位迁移与委派链穿透**：验证历史未配置权限的 Chief 自动迁移为「代我审查」。验证仅 Chief 权限目录包含「始终允许」。验证 Chief 发起的活跃内部委派链（含多跳子委派）可继承 Chief 档位并免除合法目录内跨默认工作区的强制人工降级。验证显式「只读」普通 Bot 不被隐式提权。验证外部开放入口会话及其子孙委派链严格隔离，且断链或归档段执行 fail-closed。
5. **浏览器分级松绑与四条硬红线兜底**：验证常规网页浏览、检索与本地站点点击不弹人工卡，而登录、凭据输入、支付与证据不全动作仍弹人工卡。验证在「始终允许」档位下，文件或分支删除、敏感路径写入、远端推送与外发消息、密钥授权与携带凭据材料、新增或修改未批准外部 MCP、全局插件启停与持久化定时脚本均强制挂起并弹出人工审批卡，删根与删家目录直接硬拒绝。

测试风格与夹具写法对标仓库现有的名册管理测试、工具访问策略测试、工作目录与文件边界测试、权限预设与全权限审批测试、风险矩阵自动审查测试、自主闭环测试及跨 Bot 委派拓扑隔离测试。

## Out of Scope

1. 不新建脱离普通 Bot 名册的匿名隐藏后台临时会话体系。执行统一使用普通 Bot 创建与复用。
2. 不引入每次任务完成后强制阻塞交付的独立核对子会话门禁。Chief 可按需使用只读工具自行抽检交付物。
3. 不放宽对外开放入口（Remote MCP 与外部会话）对 Chief 的调用禁令及权限边界。
4. 不修改本仓库之外其他相邻插件或独立网关包的对外协议结构。

## Further Notes

- **与既有两层动态架构的关系**：本方案与既有的「对外入口层 × 内部中台执行层」两层动态架构正交兼容。对外入口层继续面向外部调用方提供最小权限黑盒门面并严禁调用 Chief。桌面端内部协作由唯一 Chief 统管并调度同一池普通 Bot。
- **推荐分批实施顺序**：后续进入实现阶段时，建议按以下四个可独立验收的批次推进：
  1. **Batch 1**：唯一 Chief 身份锁死、多主 Bot 旧存档自动收敛迁移与客户端界面入口清理。
  2. **Batch 2**：Chief 重执行与浏览器工具双层屏蔽、跨本机常规项目免卡只读，以及 Chief 免卡创建/更新普通 Bot 与直配团队已启用能力池。
  3. **Batch 3**：四条硬红线确定性前置守卫加固与常规浏览器自动化操作分级松绑。
  4. **Batch 4**：Chief「始终允许」档位开放、旧 Chief 默认迁移「代我审查」、活跃内部委派链权限穿透与单聊常规缺口核准闭环。
