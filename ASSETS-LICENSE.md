# 非代码资产许可与溯源说明（ASSETS-LICENSE）

本仓库采用**代码与非代码资产分离许可**：
- 源代码与脚本遵循根目录 [LICENSE](./LICENSE)（MIT License）。
- `public/assets/` 下的 3D 模型、贴图、插画、音频与字体分别适用下述条款；详细逐轨校验与哈希见 [docs/AUDIO-PROVENANCE.json](./docs/AUDIO-PROVENANCE.json)。

## 1. 项目原创视觉、3D 模型与配乐（CC BY-NC 4.0）

以下资产由《灰林前哨》项目管线生成并经人工筛选、减面、重烘焙与实机调校，按 **Creative Commons Attribution-NonCommercial 4.0 International (CC BY-NC 4.0)** 许可对外共享（允许在署名出处的前提下用于非商业学习、演示与二次创作）：

- `public/assets/models/*.glb`（共 94 个压缩网格与 `manifest.json`，使用 AI 概念原画 / 3D 重建管线结合 Blender 后处理与 glTF-Transform 优化产出）
- `public/assets/textures/`（8 张四群系 PBR 地表贴图）
- `public/assets/night-art/`（10 张场景与据点氛围原画）
- `public/assets/guide/`（11 张试炼与机关引导缩略图）
- `public/assets/audio/bgm-*.{ogg,webm,m4a}`（4 轨原创背景配乐：`bgm-hub`、`bgm-explore`、`bgm-combat`、`bgm-boss`，由 AI 音乐生成管线制作）

> 透明披露：上述 3D 模型、插画、贴图与 4 轨 BGM 的原始素材包含生成式 AI 工具链辅助产出，经本地模型清理、UV/体积优化与实机校验后入库。

## 2. 第三方 CC0 1.0 公共领域音频

全部 31 轨环境音与战斗/机关/界面音效均具备可追溯来源，零未知来源文件（完整路径、字节数与 SHA-256 见 `docs/AUDIO-PROVENANCE.json`）：

### 2.1 OpenGameArt CC0 1.0（7 轨）
- `amb-ashwood.{ogg,webm,m4a}`：Rick Hoppmann — *Forest Ambience (Ludum Dare 29)*，CC0 1.0（`https://opengameart.org/`）
- `sfx/sfx-bridge-gate`、`sfx/sfx-parry`、`sfx/sfx-spell-shadow`、`sfx/sfx-sword-1`、`sfx/sfx-sword-2`、`sfx/sfx-sword-3`：artisticdude — *RPG Sound Pack*，CC0 1.0（`https://opengameart.org/content/rpg-sound-pack`）

### 2.2 Kenney CC0 1.0 及混音衍生（16 轨）
来自 Kenney（`https://kenney.nl/`）以下 4 套官方 CC0 1.0 Universal 音频包（含 10 轨裁剪/叠层与 6 轨叠加确定性 DSP 层的奇幻法术音效）：
- **Impact Sounds**（`https://kenney.nl/assets/impact-sounds`，Zip SHA-256: `029d734af1582474edf3a694d1b0cebc97c1c152f2f39fa34d4c2bafc5de77f8`）
- **RPG Audio**（`https://kenney.nl/assets/rpg-audio`，Zip SHA-256: `6dbeaf8544da958d8f2adcb4a4a4b76c1ade34a05f8ab9edccd327da7375f38b`）
- **Interface Sounds**（`https://kenney.nl/assets/interface-sounds`，Zip SHA-256: `f2193d072726d6758a5f7871b2dcc54dcce0d5c35c6f0a62f92549b327c81232`）
- **Sci-Fi Sounds**（`https://kenney.nl/assets/sci-fi-sounds`，Zip SHA-256: `119340f351a5098ad814f78719438c0da355a9ce8a4c8a3af6a8d48aa3d49e04`）

### 2.3 项目原创确定性程序合成音（8 轨，CC0 1.0）
- `amb-autumn`、`amb-mycelia`、`amb-amethyst`、`amb-underground`、`sfx/sfx-spell-lightning`、`sfx/sfx-spell-wind`、`sfx/sfx-spell-plant`、`sfx/sfx-enemy-roar`
- 由仓库内 `scripts/build-v5-audio.py` 使用固定随机种子本地合成并经 FFmpeg 转码，同样以 **CC0 1.0** 释出。

## 3. 字体与随包前端运行时

- `public/assets/fonts/Saira.ttf`：遵循 **SIL Open Font License 1.1**，完整许可原文随附于 [public/assets/fonts/Saira-OFL.txt](./public/assets/fonts/Saira-OFL.txt)。
- `public/vendor/three/`：Three.js 运行时与插件遵循 **MIT License**，许可原文见 [public/vendor/three/LICENSE](./public/vendor/three/LICENSE)。
