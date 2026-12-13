# 第三方开源组件与素材致谢（THIRD_PARTY_LICENSES）

《灰林前哨》（Ashwood Outpost）直接依赖或随仓分发以下第三方组件与公开素材，在此统一列出其许可证与出处：

| 组件 / 素材 | 版本或范围 | 许可证 | 项目主页 / 仓库内许可文件 |
|---|---|---|---|
| **Three.js** | `0.187.0`（含 `public/vendor/three/`） | MIT | https://threejs.org/ · [public/vendor/three/LICENSE](./public/vendor/three/LICENSE) |
| **meshoptimizer** — Arseny Kapoulkine | `1.1`（`public/vendor/three/addons/libs/meshopt_decoder.module.js`） | MIT | https://github.com/zeux/meshoptimizer |
| **quickjs-emscripten**（含 `@jitl/quickjs-*`） | `0.32.0` | MIT | https://github.com/justjake/quickjs-emscripten |
| **playwright-core**（仅开发验证依赖） | `1.65.0` | Apache-2.0 | https://playwright.dev/ |
| **Saira Font** | `public/assets/fonts/Saira.ttf` | SIL OFL 1.1 | https://github.com/Omnibus-Type/Saira · [public/assets/fonts/Saira-OFL.txt](./public/assets/fonts/Saira-OFL.txt) |
| **Kenney Audio Packs**（Impact / RPG / Interface / Sci-Fi） | 16 轨音效及混音底层 | CC0 1.0 | https://kenney.nl/assets · 详单见 [docs/AUDIO-PROVENANCE.json](./docs/AUDIO-PROVENANCE.json) |
| **Forest Ambience (Ludum Dare 29)** — Rick Hoppmann | `amb-ashwood` | CC0 1.0 | https://opengameart.org/ |
| **RPG Sound Pack** — artisticdude | 6 轨剑击/格挡/机关/暗影音效 | CC0 1.0 | https://opengameart.org/content/rpg-sound-pack |

## 说明
- Node.js 24 原生内置模块（如 `node:sqlite`、`node:test`、`node:http`）由运行环境提供，不随本仓库分发。
- 若你基于本仓库进行二次分发，请保留根目录 [LICENSE](./LICENSE)、[ASSETS-LICENSE.md](./ASSETS-LICENSE.md)、本文件以及 `public/assets/fonts/Saira-OFL.txt` 和 `public/vendor/three/LICENSE`。
