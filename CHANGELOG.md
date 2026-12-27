# Changelog

All notable changes to **Ashwood Outpost (《灰林前哨》)** are documented in this file.

## [v5.9.0] - 2026-12-27

### Added
- **27 种自身增益与 7 种敌方状态效果**：扩展回魔、吸血、子弹时间、镜像残影、幽灵隐身、浮空御风、斥力弹反、万象共鸣、时光回溯、噬魂叠层等自身增益，以及魅惑内斗、亡语尸爆、瘟疫传染、灵魂链接、眩晕定身、虚弱减伤、低血斩杀等敌方状态；同步开放「禁忌工坊（解除强度合理性限制）」勾选开关（跳过或通过基础教学进营地后解锁）。
- **5 行可多选标签拼装器**：支持元素 `1–2`（双系融合）、形态单选（10 项）、对敌效果 `1–3`（13 项，自动互斥聚怪/穿透与魅惑/眩晕）、自身增益 `0–3`（28 项，禁忌模式下可放宽）与节奏档位组合；离线编译器维持 `<30 KB`，窄屏展开时自动折叠新手教学卡避免遮挡。
- **静态秘典库扩容至 170 道**：新增 24 道 V5.9 精品范本，覆盖全部 7 种敌方新效果、特色自身增益与 4 道双系防抖绕身索敌术式；全部预置与秘典法术均通过靶场沙箱试演。
- **动态遭遇与四区自由靶场**：新增 43 咒式随机化遭遇导演、多搭配怪物小队与 4 档难度（默认第二档）；靶场重构为 4 区布局（含 6 名错位自由移动高血假人与高台假人、无限魔力与一键复原），移除旧版 6 群聚与冗余小字。
- **索敌、特效与本地推理桥升级**：新增随敌人体型缩放的高对比红色动态索敌圈与角色平滑转向；补齐 `heroChronoAura`、`heroRepelAura`、隐身、浮空、魅惑背叛者光环及地下层透明度优化；本地 Ollama 桥对齐 `ashwood-spell*` 优选与非思考采样默认值；补充 `AWFB1:` 法术反馈码与 `POST /api/spell-feedback`。

### Fixed
- **多球环绕索敌击中点闪烁卡抖**：`observation()` 暴露 `view.bolts[*].hitIds` 供追踪法术去重，`projectilesStep` 与离线编译器追踪循环跳过已命中目标；`handleSteer` 增加穿刺防回头转向、死点急转熔断与 3D 坡面 `vz` 对齐；逐个修复 13 个存量绕身/回旋法术（含 `风环六球` 返环冷却与逐敌 `push` 预算、`环侧火球` 失靶即时返环）。
- **特殊增益与光环层次修复**：补齐子弹时间对敌方前摇/弹道/射频的减速、分身索敌追踪、混合法术双重回响与闪现无敌兼容性；为 `heroChronoAura` / `heroRepelAura` / `charmTraitorHalo` 贴图补齐 `SRGBColorSpace` 与 `toneMapped: false`，并将 `heroRepelRing` 扩至表盘外圈同心层叠（`renderOrder: 2`, `y: 0.035`, `4.16m`），消除双开时洗色遮盖金刻度。
- **安全与跨平台加固**：单机 `POST /api/*` 强制 `Content-Type: application/json`（拒收返回 `415`）并校验归一化 `Host`；`/api/health` 移除宿主机绝对路径与 `pid`；Caddy 补齐防点击劫持头；`compileCheckAbility` 补入长度上限与超时护栏；`serveStatic` 捕获畸形 URL 返回 `400`；浏览器验证脚本统一跨平台 Chrome 路径解析；`package.json` 补齐 `version` 与 Node `>=24` 声明。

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
