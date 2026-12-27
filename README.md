# 灰林前哨 · Ashwood Outpost

《灰林前哨》是一款基于 Three.js 与 QuickJS 沙箱的 3D 动作奇幻肉鸽网页游戏。除了常规挥剑、闪避与七大源系组合战斗外，你可以在据点工坊里用自然语言构思新法术——后台代理会依据确定性原语契约编写脚本，在独立沙箱中自动完成多场景试演并交付进你的技能槽；战斗与探索全程保持本地 30Hz 零阻塞运行。

## 核心特性

- **自然语言造法与沙箱试演**：支持新造、修订、升阶重铸与双系融合四种研究模式。所有玩家与 AI 编写的法术运行在隔离的 QuickJS 沙箱内，受严格的 12 项原语、七大源系与功率预算约束（详见 [CONTRACT.md](./CONTRACT.md)）。
- **法术殿堂与 170 道内置秘典**：开局即可按元素、阶位、标签与来源五维筛选 170 道经过沙箱验证的术式（覆盖 27 种自身增益、7 种敌方状态与多球防抖绕身索敌法术），支持免覆盖四区靶场试玩、收藏、零外链技能卡生成与 `AW1:` 短分享码导入导出。
- **0 Token 离线自由造法与多选标签拼装**：内置纯前端 `<30 KB` 自然语言意图编译器与 5 行可多选标签拼装器（支持双系融合、互斥效果与禁忌工坊开关，不依赖任何云端模型 API），拼出的法术同样经过本地 QuickJS 沙箱试演后入库；开源自部署版另外支持探测本机 Ollama 服务与一键复制「外置网页 AI 咒语桥」提示词。
- **多层立体遗迹与肉鸽玩法**：内置 T1–T5 立体试炼、基于 52 个立体构件组装的随机区域行动（7 种房间机制 + 3 座首领圣殿）、带随机词缀小队与 4 档难度（默认第二档）的动态遭遇导演、四区自由靶场、支持长期地形/信标留存的流式区块世界，以及带增幅、异变与圣物构筑的深渊试炼。
- **三剑种与 36 件圣物**：可在制式长剑、灰林重剑与流光细剑间切换整备，搭配共鸣芯片、巡修员与哨戒锚点协同作战。
- **双轨零阻塞运行**：浏览器默认通过 Browser Worker 在本地独立推进 30Hz 权威模拟与 IndexedDB 存档，无需等待远程服务器往返；同时支持 Node.js 服务端权威模式与 `SQLite WAL` 持久化。
- **公网就绪的隔离与内容护栏**：多用户模式下按访客会话隔离独立数据库、限流与三段式 AI 配额，并内置 AI 输入与分享码内容安全护栏，支持站长通过环境变量挂接私有词表。

## 环境要求与快速启动

- **运行环境**：Node.js `24+`（使用内置 `node:sqlite` 与原生测试运行器）

```bash
git clone https://github.com/sqxart/ashwood-outpost.git
cd ashwood-outpost
npm install
npm start
```

启动后访问 `http://127.0.0.1:63941/` 即可开始试玩。

> 无需配置任何外部大模型 API Key 也能完整体验近战、170 道法术殿堂秘典、0 Token 离线自由造法与 5 行可多选标签拼装、T1–T5 试炼、四区靶场、随机区域行动、持久世界、无尽深渊与 `AW1:` 法术分享码导入。

### 无 Key 本地模型 / 网页 AI 造法（开源版可选）

除了内置 0 Token 意图编译器与 5 行可多选标签拼装器外，桌面/自部署模式下可在法术工坊展开「本机模型 / 外置免费网页 AI 咒语桥」：
- **本机 Ollama**：在本机启动 Ollama 后，可一键探测并选择本地编程模型直接造法，同样经 QuickJS 沙箱试演入库。
- **外置网页 AI 咒语桥**：一键复制精简造法契约提示词到任意对话工具，粘回返回的 JSON 即可自动校验试演入库。

### 启用 AI 造法与蓝图锻造（可选）

如果需要开启后台实时 AI 造法或 Tier 4 区域蓝图锻造，可以基于 [`.env.example`](./.env.example) 创建本机 `.env.local`（已被 `.gitignore` 排除，切勿提交到仓库），或在网页工坊内直接使用 **BYOK（自带 API Key）**。

默认配置 `settings.json` 中的厂商为 `qianwen-plan`（读取 `QIANWEN_TOKEN_PLAN_KEY`）。如需改用通义千问百炼、OpenAI、DeepSeek 等其他厂商，需**同时**设置 `ASHWOOD_PROVIDER` 与对应厂商密钥环境变量：

```bash
cp .env.example .env.local
# 在 .env.local 中设置厂商与密钥，例如：
#   ASHWOOD_PROVIDER=dashscope   + DASHSCOPE_API_KEY=...
#   ASHWOOD_PROVIDER=openai      + OPENAI_API_KEY=...
#   ASHWOOD_PROVIDER=deepseek    + DEEPSEEK_API_KEY=...
#   ASHWOOD_PROVIDER=qianwen-plan + QIANWEN_TOKEN_PLAN_KEY=...
node --env-file=.env.local server.mjs
```

常用环境变量（完整说明见 [`.env.example`](./.env.example) 与 `providers.mjs`）：
- `ASHWOOD_PORT`（默认 `63941`）：HTTP 服务监听端口
- `ASHWOOD_DATA_DIR`（默认 `./data`）：SQLite 与本地存档目录
- `ASHWOOD_PROVIDER` / `ASHWOOD_MODEL` / `ASHWOOD_STRONG_MODEL` / `ASHWOOD_FALLBACK_CHAIN`：覆盖 `settings.json` 默认厂商、基础模型、强模型与回退链
- 厂商密钥变量：`QIANWEN_TOKEN_PLAN_KEY`（默认 `qianwen-plan`）、`DASHSCOPE_API_KEY`（`dashscope`）、`OPENAI_API_KEY`（`openai`）、`DEEPSEEK_API_KEY`（`deepseek`）等
- `ASHWOOD_MULTIUSER=1`：开启公网多访客会话隔离模式
- `ASHWOOD_PUBLIC_MODE=1`：公网展示模式，自动关闭 `/review*` 检视入口并禁用服务端 `/api/stream`（仅保留浏览器本地模拟）
- `ASHWOOD_BLOCKLIST_FILE`：可选站长私有过滤词表路径（每行一词，支持 `#` 注释）
- `ASHWOOD_VIP_CODE`：可选站长自用免限额通行码

### Docker 部署

- **本地容器运行**（仅绑定 `127.0.0.1:${ASHWOOD_PORT:-63941}`，自动透传同目录 `.env` 中的可选 AI 厂商与密钥）：

```bash
cp .env.example .env   # 可选：按需填写 ASHWOOD_PROVIDER 与对应密钥
docker compose up --build
```

- **公网 HTTPS 生产部署**（叠加 `docker-compose.prod.yml` 与 Caddy 反向代理，自动申请证书、开启只读根文件系统与公网隔离策略；需 **Docker Compose v2.24+** 以支持 `ports: !reset []`）：

```bash
cp .env.example .env
# 将 .env 中的 ASHWOOD_DOMAIN 改为你的正式域名，并按需配置模型密钥、配额与备案信息
docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build
```

## 基础操作

| 按键 | 功能 |
|---|---|
| `WASD` / 方向键 | 移动（按住 `Shift` 疾跑，`Space` 闪避） |
| 鼠标左键 / 移动 / 滚轮 | 挥剑近战、瞄准方向与镜头缩放 |
| `Q` / `E` / `1`–`4` | 施放对应槽位法术（长按 `0.55s` 或攒满 3 层「把控」触发过载增幅） |
| `V` | 施放借用的试炼秘典（长按 `0.55s` 触发过载增幅） |
| `F` | 激活机关、与终端/石碑交互或唤醒倒地伙伴 |
| `R` / `M` | 打开法术工坊 / 返回安全据点 |
| `T` / `G` / `C` | 战术暂停 / 切换悬停检视 / 复位镜头 |
| `Tab` | 切换极简战斗视野 |
| `H` / `Esc` | 打开操作说明与帮助弹窗（工坊打开时 `Esc` / `R` 关闭工坊） |

## 测试与质量验证

```bash
# 运行带内存护栏保护的全量单元测试
npm test

# 合规与敏感词/路径泄露扫描
node scripts/scan-public-compliance.mjs

# 打包纯静态 B 站 Toy 发布包（输出 dist-toy/ 与 dist-toy.zip）
node scripts/build-toy.mjs
```

> B 站 Toy 纯静态包已集成 `toy.checkInputSafety`、`toy.llmChat`（2 轮上限 + 失败自动降级 0 Token 造法）以及 1024B 分片云存档同步，打包脚本会自动剥离非 Toy 专属本地模型探测块并拦截根绝对资源路径与 `.mjs` 后缀。

## 文档索引

- [CONTRACT.md](./CONTRACT.md)：法术运行时契约、12 项原语、七系元素效果与预算红线
- [CONTEXT.md](./CONTEXT.md)：游戏核心概念与领域术语表
- [CHANGELOG.md](./CHANGELOG.md)：公开版本更新日志
- [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)：系统架构、30Hz 同步、Browser Worker、渲染与公网隔离设计
- 架构决策记录（`docs/adr/`）：[ADR-0001](./docs/adr/0001-server-authoritative-movement-and-session-handoff.md) · [ADR-0002](./docs/adr/0002-per-visitor-sqlite-sandbox-and-ai-quota.md) · [ADR-0003](./docs/adr/0003-generalized-caster-and-dual-track-ai-evolution.md) · [ADR-0004](./docs/adr/0004-isomorphic-piece-port-and-modifier-hooks.md)
- [docs/AUDIO-PROVENANCE.json](./docs/AUDIO-PROVENANCE.json)：全部 35 轨（105 文件）音频版权与 SHA-256 溯源清单

## AI 内容与安全免责声明

1. 本项目中的「法术工坊」与「区域蓝图」调用外部大语言模型生成声明式脚本或沙箱内游戏代码。生成内容仅受限执行于无网络、无文件系统访问权限的 QuickJS 沙箱环境内，不代表项目作者立场。
2. 请勿在输入框或分享码中提交违法违规、恶意诱导或站外引流内容；公网部署者应结合自身站点合规要求通过 `ASHWOOD_BLOCKLIST_FILE` 维护过滤策略并自行管理外部模型 API 费用限额。

## 许可证

- **源代码**：遵循 [MIT License](./LICENSE)。
- **3D 模型、贴图、原画、音频与字体**：遵循 [ASSETS-LICENSE.md](./ASSETS-LICENSE.md)（原创视觉与配乐采用 CC BY-NC 4.0，第三方音效采用 CC0 1.0，Saira 字体采用 SIL OFL 1.1）。
- **第三方依赖**：见 [THIRD_PARTY_LICENSES.md](./THIRD_PARTY_LICENSES.md)。
