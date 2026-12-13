# 《灰林前哨》系统架构概览

本文面向开源贡献者与部署者，简明梳理《灰林前哨》（Ashwood Outpost）的核心运行时架构、关键不变量与模块边界。

## 1. 总体分层与双运行模式

```text
Browser (public/*.mjs, Three.js WebGL + WebAudio)
   ├── 默认模式：Local Browser Worker (/sim/* + QuickJS WASM + IndexedDB 存档)
   └── 服务端模式：HTTP Actions + SSE Delta Stream (server.mjs)
                     │
Node.js 24 Server (server.mjs + src/*.mjs)
   ├── 权威模拟与流式世界 (world.mjs + src/world.mjs + src/space.mjs)
   ├── 后台 AI 代理队列 (src/research.mjs + coding-agent.mjs + src/world-blueprint.mjs)
   ├── 会话隔离与风控 (src/session-hub.mjs + src/content-guard.mjs + src/llm-safety.mjs)
   └── 持久化 (src/store.mjs, SQLite WAL + synchronous=FULL)
```

- **默认本地模式（Browser Worker）**：静态资源与 `/sim/*` 白名单模块加载后，核心 30Hz 物理、战斗与 QuickJS 沙箱全部在客户端 Worker 内独立推进，存档持久化至浏览器 IndexedDB；仅当玩家主动发起 AI 造法/蓝图研究时才请求服务端网关。
- **服务端权威模式**：由 Node.js 24 以 30Hz 固定步长（`dt <= 0.1s`）驱动 `StreamingWorld`，通过 SSE 下发增量快照与事件帧，支持单活跃标签页控制权交接与断线完整重同步。

## 2. 移动、同步与持久化不变量

1. **禁止客户端坐标上报**：客户端仅发送带递增序号与时长边界的输入向量（移动、冲刺、挥剑、施法），本地 `src/movement.mjs` 维护单队列输入预测与确认重放，不叠加第二套平滑循环。
2. **数据一致性**：服务端 `src/store.mjs` 使用 `SQLite WAL + synchronous=FULL`，关键进度即时落盘，活跃世界每 `2.5s` 自动保存；所有扩展状态存放在纯 JSON 的 `w.ext.*` 中，使用 `null` 代替 `Infinity`。
3. **零阻塞游戏主循环**：战斗、探索与通关链路绝不阻塞等待远程大模型。AI 造法、维护站协议升版（`v1 → v2`）与区域蓝图锻造均在独立 Worker 队列中异步运行，通过确定性沙箱测试后原子合入。

## 3. 法术沙箱与 AI 内容安全护栏

- **QuickJS 隔离运行时（`ability.mjs` / `trial.mjs` / `coding-agent.mjs`）**：每个法术模块被限制在无网络、无文件系统的 QuickJS 沙箱中执行 `step(view, event, memory)`，按 `CONTRACT.md` 校验 12 项原语、七系元素与单步功率预算，超限时原子回滚。
- **AI 内容安全护栏（`src/content-guard.mjs`）**：跨端纯 ESM 模块，对所有输入执行 Unicode NFKC 与零宽字符归一化，拦截明显越狱指令、违法违禁与站外引流模式，同时保持奇幻战斗词零误杀。挂载于：
  - 法术研究与续作反馈（`src/research.mjs`）
  - 区域蓝图提示词（`server.mjs`）
  - `AW1:` 法术分享码规范化（`src/spell-share.mjs`）
  - 服务端可通过 `ASHWOOD_BLOCKLIST_FILE` 额外注入站长私有词表，所有拦截均在扣减配额前返回 HTTP `400`。

## 4. 立体空间、渲染与音频资产管线

- **52 构件立体空间（`src/space.mjs` / `src/pieces.mjs` / `src/ruin-dag.mjs`）**：统一使用多层表面（地下 `z=-4`、地表 `z=0`、高台 `z=4`）与标准连接端口拼装遗迹，并自动验证路径连通性与跨层射线遮挡。
- **渲染分层（`public/scene.mjs`、`public/layer-*.mjs`、`public/model-loader.mjs`、`public/vfx/`）**：94 槽位压缩 `.glb` 模型由 `public/assets/models/manifest.json` 驱动加载，支持切墙透视与粒子特效复用池。
- **全格式可追溯音频（`public/audio.mjs` + `docs/AUDIO-PROVENANCE.json`）**：全部 35 轨音频提供 `.ogg`、`.webm`、`.m4a`（`faststart`）三格式，来源与 SHA-256 全量登记，可由 `scripts/build-v5-audio.py` 确定性复现。

## 5. 目录职责速查

| 路径 | 职责 |
|---|---|
| `world.mjs` / `ability.mjs` / `trial.mjs` | 单场战斗引擎、QuickJS 沙箱编译执行与多场景确定性试演 |
| `coding-agent.mjs` / `providers.mjs` / `model.mjs` | AI 造法工具闭环与多供应商网关适配 |
| `src/*.mjs` | 流式世界、立体空间、经济/圣物/深渊、会话隔离、内容护栏与存储 |
| `public/*.mjs` & `public/vfx/*.mjs` | Three.js 渲染、输入预测、HUD/工坊界面与 WebAudio 引擎 |
| `scripts/` | 内存护栏测试入口、音频构建脚本、合规扫描与公开仓导出工具 |
| `tests/` | 基于 `node:test` 的确定性模拟、接口、渲染与合规回归测试套件 |
