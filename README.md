# XuanDe

单用户中文长篇小说创作工作台，核心协作模式为 **「作者担任总导演，AI 编辑部并行执行」**。作者掌控全书方向、章节分镜、修订拍板与定稿权；AI 负责分场编译、隔离执笔、多维审稿与正史资产归档。应用运行在单个 Docker 容器内，既支持配置 OpenAI 兼容网关调用云端或本地模型，也支持通过 **MCP（Streamable HTTP）** 接入 Claude Code、Codex、Antigravity 等本地 Agent。

---

## 人机协作流程

```mermaid
flowchart LR
    S1["1. 立项与素材整理"] --> S2["2. 导演分镜与主编共识"]
    S2 --> S3["3. 快速起草或分场起草并审稿"]
    S3 --> S4["4. 批注精修与差异确认"]
    S4 --> S5["5. 确认定稿与静默归档"]
    S5 -->|无缝续写下一章| S2
```

### 全局提示词

在「设置 → 全局提示词」编辑工作台的 `SYSTEM.md`，可用未保存草稿预览不同角色、作品文风和任务模式下的最终系统提示词。保存后对后续调用生效。恢复默认值仅重置全局层，不会改动模型的 `APPEND_SYSTEM.md` 或角色的 `AGENTS.md`。全局设置保存在应用数据库中，随 Agent 设置迁移。文件读写和结果校验由服务端执行。

### Pi 文件交接

作者主动发起的主编对话和策划讨论保留流式回复。其他创作任务需要支持工具调用的模型。每次调用使用独立临时目录，Pi 先用 `read_task_file` 读取 `input.json`，查书产生的证据也按文件读取。通过 `write_task_file` 写入 `result.md`（正文）或 `result.json`（结构化结果）。收件箱也支持 Python 写入 `plan.json`。

服务端从文件读取并校验结果，任务结束时清理临时目录。只回复文字、缺失结果或校验失败均不会交付。材料仍通过工具上下文传给所选模型，调试记录不保存文件内容。外部 Agent 接单时须通过 `model_task_submit` 的 `toolCalls` 读写文件。仅返回文本的 CLI 桥接无法执行文件任务。

### 角色分工

- **作者（总导演）**：制定总大纲与文风、编写每章分镜、审核并追注修改意见、预览差异后确认改稿、拍板最终定稿。**未经作者触发或确认，AI 不会擅自起草、覆盖工作稿或代替定稿。**
- **AI 编辑部（7 个专职角色，可各自绑定不同模型与思考强度）**：

| 角色 | 职责定位 | 信息权限与特点 |
| :--- | :--- | :--- |
| **主编** `chief` | 全书多轮对话、拆解立项蓝图、维护「编辑部决议账本」、派发与裁决工作流 | 拥有全书视野与查书/派活工具 |
| **策划** `planner` | 卷内分批接力撰写章纲；将作者分镜编译为脱敏分场单 `SceneSpec` | 可读隐藏设定与 `secretNote`，输出前做防剧透脱敏 |
| **执笔** `writer` | 按脱敏分场单起草、局部外科改写、整章重写或定幅扩精 | **无状态、零全局工具隔离**，绝不接触隐藏设定与剧透 |
| **连续性审稿** `continuity` | 核查时间线、人物状态/别名、物品流转与世界规则矛盾 | 可调用只读查书工具核对前文证据 |
| **文学审稿** `editor` | 核查信息重复、提前揭晓、视角越界与 AI 腔套话 | 对标全书文风与本场披露边界 |
| **归档** `archivist` | 从已定稿正文提取有原文依据的场景切片、正史变化与资产增量 | 长章按段并发抽取，只认作者确认过的正式正文 |
| **收件箱整理** `organizer` | 将散落的大纲、设定、笔记与旧稿文件分类入库 | 在临时 Python 沙箱中无损切分预览，作者确认后写入 |

### 五步创作闭环

1. **立项拆卷或导入存量材料**
   - **新书立项**：打开「立项蓝图」，输入故事总大纲、期望卷数/总章数与单章基准字数。主编拆解出卷目与起止锚点后，策划按「卷内分批接力、跨卷并行」生成每章小纲，并自动保护已有正文或已动笔的章节。
   - **已有素材/草稿**：零碎设定、长篇大纲或旧稿可直接拖入「收件箱」，由整理 Agent 在临时沙箱中无损解析并生成预览方案后再入库；也可直接用「导入手稿」逐章导入 Markdown / TXT。

2. **导演分镜与主编共识**
   - 切至章节的「**分镜与小纲**」视图，确认本章小纲，写明核心想法、目标氛围与禁区，并拖拽编排**细节分镜卡片**（标为「必达」或「可选」；后续伏笔可写入仅主编/策划可见的 `secretNote`）。
   - 需要讨论剧情或查证前文时，可点击顶栏「**主编**」按需呼出抽屉对话（默认收起，保持专注写作）；跨章文风、剧情锁定或创作禁区可在「**作品设定 → 编辑部决议**」统一维护（也可由主编自动记入），后续章节自动生效。

3. **根据小纲生成初稿**
   - 在「分镜与小纲」点击「**开始生成本章初稿**」，默认使用「**快速起草**」。前章如有归档任务，会先等它完成。策划结合小纲、分镜、前文和生效决议整理脱敏分场，执笔一次写完整章，写完即交付。策划和执笔各执行一个文件任务，每个任务至少包含读、写两轮。需要批注时，可在正文页点击「**AI 复审**」。
   - 长章或多线叙事可选择「**分场起草并审稿**」。策划可调用工具查书，执笔逐场写作，独立场次可并行。交付前检查连续性、文笔和分镜，发现严重问题时自动修订最多 1 轮并复核，随后交付正文和批注。
   - HTTP 接口 `/draft/generate` 和 MCP 工作流 `draft_generate` 均支持 `mode` 参数。默认值为 `quick`，传 `full` 可启用分场起草和审稿。确认已有分场仍适用时，可传 `reuseExistingScenes: true` 跳过策划调用。

4. **批注精修与确认式改稿**
   - 在「**正文与批注**」中，作者可直接修改正文（`Ctrl + S` 保存工作稿）、切换「纯净阅读」隐藏高亮，或在设定基准字数后使用状态栏「一键扩写 / 一键精简」直接触发定幅扩精与 Diff 确认；选中正文会弹出工具条，支持直接「添加批注」或「问主编」。
   - 右侧「**批注轨道**」汇总作者批注、连续性问题、文学建议与分镜遗漏，支持**采纳 / 采纳并追注 / 忽略**，并可随时点击「AI 复审」重新体检。
   - 确认修订前可先点「主编预判」评估影响范围，再选择：
     - **确认局部调整**：将互不重叠选区派发给多个执笔并行改写并精准缝合，**未批注段落一字不动**；
     - **确认整章调整**：统筹落实全部选中批注并保留未质疑情节与必达分镜。
   - 修订结果先在「**差异对照（Diff）**」中展示，由作者预览确认后才写入工作稿，也可随时放弃。

5. **确认定稿与后台静默归档**
   - 点击顶部「**确认本章完成**」，正式定稿立即落盘，作者**无需等待**即可切到下一章继续写分镜。
   - 归档流程在后台静默运行：提取正史变化与资产增量，自动过滤一次性路人，并在严格保护「**作者手工编辑锁定字段**」的前提下自动合并入人物卡、词条库与正史台账；每次自动变更均记录在「**自动入库审计**」，支持随时单条撤销。

### 关键协作护栏

- **防剧透物理隔离**：人物私密背景（`background`）、隐藏词条（`visibility = secret`）与分镜 `secretNote` 仅主编、策划与审稿可见，绝不透传给执笔。
- **作者主权优先**：多条批注冲突时无条件以作者批注和追注为准；生成或修订期间若作者已手动修改正文，AI 产物会自动保留为候选稿，绝不静默覆盖；修改已定稿章节或外部 Markdown 后，受影响后章会标为「待重建」，可随时通过「按章归档」顺序重建。
- **全流程可观测**：在「**设置 → 运行状态 → 诊断与报文**」面板可全屏查看每次工作流的节点状态、工具调用状态和输入文件名，任务失败或中断时可直接重试。

---

## 适用与不适用人群

### 适合你，如果你属于：

- **写长篇、重逻辑与设定的作者**（如悬疑推理、群像、设定流、多线长篇）：需要管理多卷多章、伏笔回收、人物别名与持有物变化，避免写到后文「吃书」。
- **想当「总导演」而非「抽卡员」的创作者**：愿意亲手定大纲、写分镜卡片、在批注轨道拍板改法，让 AI 严格按视角与信息边界执行，而不是放任 AI 自由发挥。
- **有存量设定/草稿、看重数据自主权的作者**：手稿以 Markdown 落盘在自有数据卷中，零碎笔记与旧稿可通过「收件箱」整理接续，且支持自配模型网关按角色搭配不同模型。

### 不太适合你，如果你期望：

- **「输入一句话全自动挂机写完一本书」**：XuanDe 把分镜、改稿应用与定稿确认权留给作者，没有一键爆款套路模板，也不支持无人工介入的无人驾驶连载。
- **短篇创作或轻量单次对话润色**：几千字的短篇随笔很少需要分场单、正史台账与双路审稿，使用整套闭环反而偏重。
- **零门槛即开即用或极低 Token 消耗**：需要自行通过 Docker 部署并配置模型 API 网关；单章完整闭环包含策划分场、隔离执笔、三路初审与静默归档，调用次数和耗时高于单轮对话。
- **多人团队协同或复杂富文本/剧本排版**：系统为单作者工作台，正文聚焦纯 Markdown 写作，不提供多人实时协作权限、图文混排或标准剧本格式导出。

---

## 快速启动（Docker）

需要 Docker 与 Docker Compose，无需克隆源码。新建 `compose.yaml`（将 `XUANDE_PASSWORD` 改为至少 8 位的登录密码，如需固定版本可将 `latest` 替换为指定标签）：

```yaml
services:
  xuande:
    image: ghcr.io/pzweuj/xuande:latest
    ports:
      - "127.0.0.1:3000:3000"
    environment:
      XUANDE_PASSWORD: your-password-at-least-8-chars
      COOKIE_SECURE: "false"
    volumes:
      - xuande-data:/data
    mem_limit: 512m
    restart: unless-stopped

volumes:
  xuande-data:
```

启动与更新：

```sh
docker compose up -d
# 后续更新到最新镜像
docker compose pull && docker compose up -d
```

启动后在浏览器打开 `http://localhost:3000` 登录（健康检查端点为 `/health`）：

1. **配置模型或直接接入外部 Agent**：
   - **传统 API 网关**：点击右上角「设置 → 模型设置」，新增网关（填写 Base URL、API Key、并发上限与默认协议 `Chat Completions` 或 `Responses`）与模型并测试；首个模型会自动绑定全部 7 个协作角色，可在「Agent 设置」按角色调整模型、思考强度与专属提示词。
   - **本地 Agent 接入**。在「设置 → MCP 接入」生成配置并连接客户端。可以调用已配置模型的内置 Agent，也可以让支持子 Agent 的客户端使用自身模型，跳过 XuanDe 的模型设置。
2. **访问与数据卷**：默认仅绑定宿主机回环 `127.0.0.1:3000`，局域网访问可改为 `0.0.0.0:3000` 或宿主机局域网 IP；HTTPS 反向代理后需开启 `COOKIE_SECURE: "true"` 并关闭代理缓冲；也可用 `XUANDE_PASSWORD_FILE` 通过 Docker Secret 注入密码。所有作品手稿、SQLite 数据库与用于加密 API Key 的 `secrets/gateway.key` 均保存在 `/data` 卷中，备份或迁移时请完整保留该数据目录。

---

## MCP 接入与本地 Agent 协作

进入「设置 → MCP 接入」，选择 Claude Code、Codex 或 Antigravity / JSON，点击「生成密钥和配置」，将配置复制到客户端。已有密钥可直接填入配置模板。XuanDe 通过 Streamable HTTP 提供 `/mcp` 端点，同时支持：

- **静态密钥鉴权**：`Authorization: Bearer <MCP_KEY>`（也兼容 `X-XuanDe-Key: <MCP_KEY>`）。
- **OAuth 2.0 兼容鉴权**（PKCE S256 + 动态客户端注册 + 刷新令牌轮换）：支持 OAuth 的 MCP 客户端可直接填写 `/mcp` 地址发起授权，服务器提供 RFC 9728（`/.well-known/oauth-protected-resource`）、RFC 8414（`/.well-known/oauth-authorization-server`）、RFC 7591（`POST /oauth/register`）、`/oauth/authorize`、`/oauth/token` 与 `/oauth/revoke`。若部署在反向代理后，可通过 `XUANDE_PUBLIC_URL`（如 `https://xuande.example.com`）或 `TRUST_PROXY=true` 指定对外地址。

接入一次即可按任务选择执行方式。直接在本地 Agent 的对话中说出作品、章节和要求即可。

### 调用 XuanDe 内置 Agent

> 请调用 XuanDe 内置编辑部复审第三章，只写批注，保留原稿。

本地 Agent 用 `get_runtime_status` 确认相关角色已绑定可用模型。它可以通过 `chat_with_chief` 与主编讨论，也可以用 `start_workflow` 启动写稿、复审或归档任务，再用 `manage_workflow` 查询进度。

### 本地 Agent 自建子 Agent

> 请用你自己的模型创建两个独立子 Agent，分别审查第三章的情节连贯性和文风，把意见写回 XuanDe 的批注。

客户端需支持创建独立子 Agent。XuanDe 提供角色规范、作品材料和结果存储，无需配置模型。支持 MCP 提示词的客户端可使用 `xuande-editorial-orchestrator` 获取完整流程。

- 本地 Agent 通过 `get_role_brief` 获取各角色的材料。执笔时只把 `writer` 返回的脱敏 `systemPrompt` 和 `payload` 交给全新、无主会话历史的子 Agent，汇总正文后用 `save_draft` 保存。
- 复审时由 `continuity` 和 `editor` 分别检查连续性和文风，通过 `manage_annotations` 写回批注。
- 作者确认定稿后，调用 `finalize_chapter(skipArchive=true)`，再由 `archivist` 子 Agent 提取正史和资产，通过 `commit_archive` 归档。

---

### 选择模型请求发起方

在「模型设置 → 网关配置」新增或编辑网关，选择「请求发起方」。同一网关下的模型共用这个设置，支持 Chat Completions 和 Responses。

- **服务端（默认）** 由 XuanDe 服务进程连接模型。已有网关升级后保持此模式，适合需要在关闭网页后继续执行的任务。
- **客户端（当前浏览器）** 由发起任务的标签页连接模型，适用于只有本机能访问的网关。服务端仍负责准备提示词、调度工具和处理流式结果。请保持标签页打开，刷新或断开连接会中断调用，不会自动改由服务端请求。

客户端模式需在每个浏览器中确认地址并保存网关。无需 API Key 时可留空。浏览器密钥明文保存在本站的 localStorage 中，退出登录后仍保留，请只在可信设备使用。切回服务端或删除网关会移除当前浏览器的密钥。原服务端密钥不会下发，地址不变时切回服务端可继续使用。更换 Base URL 后需重新填写密钥。迁移包保留请求发起方，不含客户端密钥。

浏览器必须能直接访问网关。跨域时网关需允许工作台来源的 POST 请求和预检请求，并允许 Content-Type 和 Authorization 请求头。HTTPS 页面建议搭配 HTTPS 网关。若使用反向代理，请为 `/api/browser-gateway` 开启 WebSocket 转发并保留原始 Host。配置后点击模型卡片的「测试模型」验证。

### 连接本地模型

XuanDe 可以通过 OpenAI 兼容 API 连接 Strata、Ollama、Basalt 等本地模型服务。先在运行浏览器的设备上启动模型服务，再在「模型设置」中添加网关：

1. 将「请求发起方」设为「客户端（当前浏览器）」，默认协议选 `Chat Completions`。
2. 填写模型服务的 API 前缀，例如 Strata 使用 `http://127.0.0.1:18080/v1`，Ollama 使用 `http://127.0.0.1:11434/v1`，Basalt 默认使用 `http://127.0.0.1:8080/v1`。端口以实际启动配置为准。
3. 本地服务无需鉴权时，API Key 可以留空。新增模型时填写服务提供的模型 ID 或别名，再点击「保存并测试」。

`127.0.0.1` 指运行浏览器的设备。如果模型服务运行在另一台设备，请填写浏览器能够访问的地址。如果选择服务端发起请求，地址需要从 XuanDe 容器内可达，容器中的 `127.0.0.1` 指容器自身。

模型服务需要允许 XuanDe 的网页来源跨域访问。下面的 `https://xuande.example.com` 仅作示例，请替换成浏览器地址栏中 XuanDe 的实际来源，即协议、主机和端口，例如 `http://localhost:3000`。来源不包含路径和末尾的 `/`。

#### Strata

在启动 Strata 使用的模型配置 JSON 中，添加或更新顶层 `cors_origins`，保留原有模型和运行参数：

```json
{
  "cors_origins": ["https://xuande.example.com"]
}
```

示例只展示需要添加的字段。保存后重启 Strata。该设置允许指定来源访问 `/v1/*`。详见 [Strata 跨域配置](https://github.com/calvinvette/strata-inference-orin/blob/main/docs/DETAILS.md)。

#### Ollama

启动 Ollama 服务时设置 `OLLAMA_ORIGINS`。多个来源使用逗号分隔。

```sh
OLLAMA_ORIGINS="https://xuande.example.com" ollama serve
```

Windows PowerShell 中可使用：

```powershell
$env:OLLAMA_ORIGINS = "https://xuande.example.com"
ollama serve
```

如果 Ollama 已作为后台服务或桌面应用运行，请先在其启动环境中设置该变量，再重启该服务或应用。默认的 localhost 来源也会被允许。详见 [Ollama 环境变量实现](https://github.com/ollama/ollama/blob/main/envconfig/config.go)和 [OpenAI 兼容接口](https://docs.ollama.com/api/openai-compatibility)。

#### Basalt

以下配置适用于 [jesdga95/basalt](https://github.com/jesdga95/basalt)。在现有配置文件的 `server` 对象中添加 `cors-origin`，保留其他字段：

```json
{
  "server": {
    "cors-origin": ["https://xuande.example.com"]
  }
}
```

也可以在启动命令中加入 `--cors-origin https://xuande.example.com`。保存配置后重启 Basalt，具体版本的配置结构请参阅 [Basalt 配置参考](https://github.com/jesdga95/basalt/blob/main/docs/configuration/index.md)。

#### 检查连接

修改模型服务配置后，可以从运行浏览器的设备发送预检请求。将示例中的地址和来源替换为实际值：

```sh
curl -i -X OPTIONS "http://127.0.0.1:18080/v1/chat/completions" \
  -H "Origin: https://xuande.example.com" \
  -H "Access-Control-Request-Method: POST" \
  -H "Access-Control-Request-Headers: content-type,authorization"
```

响应需要包含允许该来源的 `Access-Control-Allow-Origin`，并允许 `POST` 及请求中的头。HTTP 204 本身并不表示跨域已配置成功。预检通过后，在 XuanDe 的模型卡片点击「测试模型」；如仍失败，可查看浏览器开发者工具的控制台和网络面板。浏览器提示访问本地网络或回环网络时，需要允许对应权限。
