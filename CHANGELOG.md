# Changelog

All notable changes to **Ashwood Outpost (《灰林前哨》)** are documented in this file.

## [v5.1.0] - 2026-12-22

### Added
- **法术槽冷却充能可视化与手感音效**：PC 矩形法术槽改为降低不透明度 + 从左到右水平充能恢复进度与底部进度条，手机圆形按键保持顺时针扇形遮罩；新增冷却就绪高亮闪光、减 CD、缺蓝拒绝等反馈动效与 3 项手感音效。
- **法术殿堂与 106 道内置秘典**：扩展并验证 `public/assets/codex/spells-v1.json` 至 106 道可执行术式（全部通过规范化、内容安全检查、`AW1:` 往返与 QuickJS 沙箱试演），新增五维筛选（关键词 / 元素 / 阶位 / 标签 / 来源）、免覆盖靶场试玩、收藏与零外链技能卡渲染（支持相册保存与分享兜底）。
- **B 站 Toy 真·AI 一句话造法闭环**：新增极简契约提示词模块 `src/toy-spell-prompt.mjs` 与前端造法闭环 `public/toy-spell-forge.mjs`（`checkInputSafety` → `toy.llmChat` → QuickJS 沙箱试演 → 最多 1 轮自动修复），覆盖全部 11 种官方 `llmCode` 错误映射与失败一键降级 0 Token 造法。
- **0 Token 离线自由造法与符文积木 V1**：新增零依赖 `<30 KB` 编译器 `src/offline-spell-compiler.mjs`，支持中文自由文本意图编译与 4 段符文积木拼装（覆盖 32 条测试提示与 48 组积木组合，100% 通过 QuickJS 试演）。
- **开源自部署版无 Key 增强**：在非 Toy 模式下新增本机 Ollama 探测桥接与外置网页 AI 咒语桥，并在 Toy 打包阶段自动剥离相关代码块。
- **私密性与分享偏好模块**：新增 `public/plaza-prefs.mjs`，支持默认分享策略、默认匿名与单法术可见性本地读写。

### Fixed
- **Toy 子路径动态导入 404**：将 `public/workshop-ui.mjs` 中的 `plaza-prefs.mjs`、`spell-codex-card.mjs`、`toy-spell-forge.mjs` 动态导入改为相对路径 `./*.mjs`，补齐 `runToyAi` 异常兜底，并升级 `scripts/build-toy.mjs` 对目录与 ZIP 内文本条目的根绝对静态资源路径进行改写与硬断言拦截。
- **Toy 网关超时提示映射**：在 `public/toy-spell-forge.mjs` 中将 `Failed to fetch` / `NetworkError` / `Load failed` 映射至 `timeout` 并保留一键降级 0 Token 入口。
- **Toy 云存档分片同步**：升级 `public/toy-bridge.mjs` 为 UTF-8 字符安全 `<=900B` 分片批量写入（单 key 严守 `<=1024B`），增加版本号与哈希校验、极限超容降级保活与旧单键存档向后兼容。
- **Toy 静态包字面量清理**：构建脚本剥离非 Toy 分支的 `11434`/`ollama` 静态字面量，并加入 `verifyToyBundle()` 硬断言。
- **UI 细节与玩家向文案打磨**：修复 PC 端与 `390px` 窄屏下按钮换行、关闭键压框及技能卡副标题技术词露出问题；将法术工坊、分享弹窗与试玩提示中的开发者术语统一替换为玩家易懂表达（内部 `AW1:` 口令指纹与校验逻辑保持兼容）。
- **多端性能优化与首放法术卡顿消除**：完成着色器预热、区块分帧步进、HUD 防回流与 SQLite 同步优化；将动态冷却渐变改为静态底色 + GPU `transform: translateX(...)` 合成，移除局内 7 处 PC HUD `backdrop-filter: blur(4px)` 读回，并新增 `prewarmHudRaster()` 与 Worker `prepareAbilityRuntime()` 预热，消除首次施法与冷却结束闪光时的 `150–217ms` Skia 光栅瞬冻。

## [v5.0.0] - 2026-12-13

### Added
- 首个公开开源版本：完成 Three.js 3D 渲染、94 个 S1 微缩模型、QuickJS 法术沙箱、12 原语与七大源系、T1–T5 立体试炼、随机区域行动、深渊无尽试炼、三剑切换与 36 件圣物系统。
- 落地 Browser Worker 30Hz 本地权威模拟与 IndexedDB 存档、Node.js `SQLite WAL` 服务端模式、Docker / Caddy 公网部署配置及多访客会话隔离与内容安全护栏。
- 支持纯静态 bilibili Toy 打包管线与 `AW1:` 短分享码。
