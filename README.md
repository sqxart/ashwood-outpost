# 灰林前哨 · Ashwood Outpost

<p align="center">
  <strong><a href="./README.md">简体中文</a> · <a href="./README.en.md">English</a></strong>
</p>

<p align="center">
  <a href="https://sqxart.github.io/ashwood-outpost/"><img alt="在线试玩" src="https://img.shields.io/badge/Play_Online-GitHub_Pages-facc15?style=for-the-badge&logo=githubpages&logoColor=161616"></a>
  <a href="https://huggingface.co/sqxart/ashwood-spell-4b-rft-gguf"><img alt="4B RFT GGUF" src="https://img.shields.io/badge/HF_Model-4B_RFT_GGUF_(3.1G)-111827?style=for-the-badge&logo=huggingface"></a>
  <a href="https://huggingface.co/sqxart/ashwood-spell-14b-rft-gguf"><img alt="14B RFT GGUF" src="https://img.shields.io/badge/HF_Model-14B_RFT_GGUF_(11.3G)-111827?style=for-the-badge&logo=huggingface"></a>
  <a href="./LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/License-MIT-0f766e?style=for-the-badge"></a>
</p>

《灰林前哨》是一款基于 **Three.js + QuickJS WASM 沙箱** 的 3D 动作奇幻肉鸽网页游戏。除了挥剑、闪避与七大源系组合战斗外，你可以在据点工坊里用自然语言构思新法术——模型会依据确定性原语契约编写脚本，在无网络、无文件权限的隔离沙箱内完成多场景试演并装配入槽；战斗与探索全程在本地 30Hz Worker 零阻塞运行。

- **零安装在线试玩**：[https://sqxart.github.io/ashwood-outpost/](https://sqxart.github.io/ashwood-outpost/)（纯浏览器 Browser Worker + IndexedDB，内置 170 道秘典与 0 Token 离线/多选标签造法；若本机启动 Ollama 也可直连本地模型实时造法）
- **开源专属造法小模型（GGUF）**：基于双朝向 QuickJS 物理沙箱做 On-Policy RFT 微调的 `Qwen3-4B-RFT` / `Qwen3-14B-RFT` 权重已开源至 Hugging Face，190 题盲测自愈通过率 **`98.95%`**

<table>
  <tr>
    <td width="33%"><img src="./docs/screenshots/v59-dual-spell-circles.jpg" alt="星晷齿轮大钟阵与八曜风障弹反阵双开实机" width="100%"></td>
    <td width="33%"><img src="./docs/screenshots/v59-repel-deflection.jpg" alt="八曜风障弹反阵实时偏转敌方弹幕" width="100%"></td>
    <td width="33%"><img src="./docs/screenshots/v59-spell-hall-170.jpg" alt="法术殿堂 170 道内置秘典筛选界面" width="100%"></td>
  </tr>
  <tr>
    <td align="center"><sub>星晷大钟时停 + 八曜风障弹反双开</sub></td>
    <td align="center"><sub>实时弹反敌方弹幕</sub></td>
    <td align="center"><sub>法术殿堂 · 170 道沙箱验证秘典</sub></td>
  </tr>
</table>

## 专属本地造法小模型（Ollama 一键直跑）

我们基于《灰林前哨》实机契约（12 项原语、七大源系、27 种自身增益与 7 种敌方新效果），通过北/东双朝向 QuickJS 物理沙箱自动过滤构建数据集，并完成 On-Policy RFT 训练：

```bash
# 推荐：主流显卡（4–6 GB 显存，~269 tok/s，190 题盲测 R2+自愈 98.95%）
OLLAMA_ORIGINS=* ollama run hf.co/sqxart/ashwood-spell-4b-rft-gguf:Q6_K

# 高配旗舰（16 GB+ 显存，190 题盲测 R1 裸过 87.89%，双朝向掉分 0/0）
OLLAMA_ORIGINS=* ollama run hf.co/sqxart/ashwood-spell-14b-rft-gguf:Q6_K
```

启动后打开[在线试玩页](https://sqxart.github.io/ashwood-outpost/)或本地服务，在**法术工坊 → 本机模型 / 外置免费网页 AI 咒语桥**点击「探测本机 Ollama」，游戏会自动优选 `ashwood-spell*` 并附带 `repeat_penalty=1.05` 与非思考采样参数。

| 模型仓库 | 体积 | 190 题综合 R1 / R2 裸过 | 叠加 0 Token 自愈 | 对比未微调 32B 基模 |
|---|---:|---:|---:|---|
| [`ashwood-spell-4b-rft-gguf`](https://huggingface.co/sqxart/ashwood-spell-4b-rft-gguf) (`Q6_K`) | 3.1 GiB | 84.74% / 90.53% | **97.89% / 98.95%** | 体积小 **21×**，速度 **~269 tok/s** |
| [`ashwood-spell-14b-rft-gguf`](https://huggingface.co/sqxart/ashwood-spell-14b-rft-gguf) (`Q6_K`) | 11.3 GiB | **87.37% / 93.68%** | **97.89% / 98.95%** | 双朝向掉分 **0 / 0**，3+ 原语复合率 **67.0%** |
| 未微调 `Qwen2.5-Coder-32B-Instruct` BF16（对照） | 65.0 GiB | 49.47% / 64.21% | 83.68% / 89.47% | 速度 21.1 tok/s |

*(启用 `repeat_penalty=1.05` 后 JSON 解析率均为 `100%`。)*

## 核心特性

- **自然语言造法与沙箱试演**：支持新造、修订、升阶重铸与双系融合四种研究模式。所有玩家与 AI 编写的法术运行在隔离的 QuickJS 沙箱内，受严格的 12 项原语、七大源系与功率预算约束（详见 [CONTRACT.md](./CONTRACT.md)）。
- **法术殿堂与 170 道内置秘典**：开局即可按元素、阶位、标签与来源五维筛选 170 道经过沙箱验证的术式（覆盖 27 种自身增益、7 种敌方状态与多球防抖绕身索敌法术），支持免覆盖四区靶场试玩、收藏、零外链技能卡生成与 `AW1:` 短分享码导入导出。
- **0 Token 离线自由造法与多选标签拼装**：内置纯前端 `<30 KB` 自然语言意图编译器与 5 行可多选标签拼装器（支持双系融合、互斥效果与禁忌工坊开关，不依赖任何云端模型 API）；桌面与静态试玩版另外支持探测本机 Ollama 服务与「外置网页 AI 咒语桥」。
- **多层立体遗迹与肉鸽玩法**：内置 T1–T5 立体试炼、基于 52 个立体构件组装的随机区域行动（7 种房间机制 + 3 座首领圣殿）、带随机词缀小队与 4 档难度的动态遭遇导演、四区自由靶场、流式区块持久世界与无尽深渊试炼。
- **三剑种与 36 件圣物**：可在制式长剑、灰林重剑与流光细剑间切换整备，搭配共鸣芯片、巡修员与哨戒锚点协同作战。
- **双轨零阻塞运行**：默认通过 Browser Worker 在本地推进 30Hz 权威模拟与 IndexedDB 存档；同时支持 Node.js 服务端权威模式与 `SQLite WAL` 持久化。
- **实战数据与 0 消耗法术重构（V6.0）**：内置「本房/本场」与「本局累计」双口径实战数据面板（`K` 键速览），覆盖命中率、DPC / DPM、卡手诊断与承伤 Top 2 威胁；`修改旧魔法` 全程 0 消耗不限次数，内置默认收纳的 6 类定向重构卡、一键版本回退、谱系折叠与芯片引用保护，以及后台炼成 10s 倒计时热切条和阵亡复盘再战闭环。
- **公网就绪的隔离与内容护栏**：多用户模式下按访客会话隔离独立数据库、限流与三段式 AI 配额，并内置 AI 输入与分享码内容安全护栏。

## 本地快速启动

- **运行环境**：Node.js `24+`（使用内置 `node:sqlite` 与原生测试运行器）

```bash
git clone https://github.com/sqxart/ashwood-outpost.git
cd ashwood-outpost
npm install
npm start
```

启动后访问 `http://127.0.0.1:63941/` 即可游玩（不配任何外部 API Key 也可完整体验 170 道秘典、0 Token 离线自由造法、多选标签拼装、五阶试炼、四区靶场与无尽深渊）。

### 启用云端 AI 造法与蓝图锻造（可选）

基于 [`.env.example`](./.env.example) 创建 `.env.local`（已被 `.gitignore` 排除），或在网页工坊内直接使用 **BYOK（自带 API Key）**：

```bash
cp .env.example .env.local
# 同时设置厂商与对应密钥，例如：
#   ASHWOOD_PROVIDER=dashscope    + DASHSCOPE_API_KEY=...
#   ASHWOOD_PROVIDER=openai       + OPENAI_API_KEY=...
#   ASHWOOD_PROVIDER=deepseek     + DEEPSEEK_API_KEY=...
#   ASHWOOD_PROVIDER=qianwen-plan + QIANWEN_TOKEN_PLAN_KEY=...
node --env-file=.env.local server.mjs
```

### Docker 部署

```bash
# 本地容器（仅绑定 127.0.0.1:63941）
cp .env.example .env
docker compose up --build

# 公网 HTTPS（需 Docker Compose v2.24+，叠加 Caddy 反向代理与只读根文件系统）
docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build
```

## 基础操作

| 按键 | 功能 |
|---|---|
| `WASD` / 方向键 | 移动（按住 `Shift` 疾跑，`Space` 闪避） |
| 鼠标左键 / 移动 / 滚轮 | 挥剑近战、瞄准方向与镜头缩放 |
| `Q` / `E` / `1`–`4` | 施放对应槽位法术（长按 `0.55s` 或攒满 3 层「把控」触发过载增幅） |
| `V` | 施放借用的试炼秘典 |
| `F` | 激活机关、与终端/石碑交互或唤醒倒地伙伴 |
| `R` / `K` / `M` | 打开法术工坊 / 查看实战数据 / 返回安全据点 |
| `T` / `G` / `C` | 战术暂停 / 切换悬停检视 / 复位镜头 |
| `Tab` | 切换极简战斗视野 |
| `H` / `Esc` | 打开操作说明与帮助弹窗 |

## 测试与静态构建

```bash
npm test                                    # 全量单元测试
node scripts/scan-public-compliance.mjs     # 合规与敏感信息扫描
node scripts/build-toy.mjs --pages          # 生成零后端静态站 dist-pages/（保留 Ollama 桥）
node scripts/build-toy.mjs                  # 打包纯静态 B 站 Toy 包 dist-toy.zip
```

## 文档索引

- [CONTRACT.md](./CONTRACT.md)：法术运行时契约、12 项原语、七系元素效果与预算红线
- [CONTEXT.md](./CONTEXT.md)：游戏核心概念与领域术语表
- [CHANGELOG.md](./CHANGELOG.md)：公开版本更新日志
- [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)：系统架构、30Hz 同步、Browser Worker、渲染与公网隔离设计
- 架构决策记录（`docs/adr/`）：[ADR-0001](./docs/adr/0001-server-authoritative-movement-and-session-handoff.md) · [ADR-0002](./docs/adr/0002-per-visitor-sqlite-sandbox-and-ai-quota.md) · [ADR-0003](./docs/adr/0003-generalized-caster-and-dual-track-ai-evolution.md) · [ADR-0004](./docs/adr/0004-isomorphic-piece-port-and-modifier-hooks.md)
- [docs/AUDIO-PROVENANCE.json](./docs/AUDIO-PROVENANCE.json)：全部 35 轨（105 文件）音频版权与 SHA-256 溯源清单

## AI 内容与安全免责声明

1. 本项目中的「法术工坊」与「区域蓝图」调用大语言模型生成声明式脚本或沙箱内游戏代码。生成内容仅受限执行于无网络、无文件系统访问权限的 QuickJS 沙箱环境内，不代表项目作者立场。
2. 请勿在输入框或分享码中提交违法违规、恶意诱导或站外引流内容；公网部署者应结合自身站点合规要求通过 `ASHWOOD_BLOCKLIST_FILE` 维护过滤策略并管理外部模型 API 费用限额。

## 许可证

- **源代码**：遵循 [MIT License](./LICENSE)。
- **3D 模型、贴图、原画、音频与字体**：遵循 [ASSETS-LICENSE.md](./ASSETS-LICENSE.md)（原创视觉与配乐采用 CC BY-NC 4.0，第三方音效采用 CC0 1.0，Saira 字体采用 SIL OFL 1.1）。
- **第三方依赖**：见 [THIRD_PARTY_LICENSES.md](./THIRD_PARTY_LICENSES.md)。
