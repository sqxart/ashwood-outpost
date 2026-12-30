# Ashwood Outpost

<p align="center">
  <strong><a href="./README.md">简体中文</a> · <a href="./README.en.md">English</a></strong>
</p>

<p align="center">
  <a href="https://sqxart.github.io/ashwood-outpost/"><img alt="Play Online" src="https://img.shields.io/badge/Play_Online-GitHub_Pages-facc15?style=for-the-badge&logo=githubpages&logoColor=161616"></a>
  <a href="https://huggingface.co/sqxart/ashwood-spell-4b-rft-gguf"><img alt="4B RFT GGUF" src="https://img.shields.io/badge/HF_Model-4B_RFT_GGUF_(3.1G)-111827?style=for-the-badge&logo=huggingface"></a>
  <a href="https://huggingface.co/sqxart/ashwood-spell-14b-rft-gguf"><img alt="14B RFT GGUF" src="https://img.shields.io/badge/HF_Model-14B_RFT_GGUF_(11.3G)-111827?style=for-the-badge&logo=huggingface"></a>
  <a href="./LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/License-MIT-0f766e?style=for-the-badge"></a>
</p>

**Ashwood Outpost** is a browser-based 3D action roguelite powered by **Three.js** and an isolated **QuickJS WASM sandbox**. Beyond melee combos, dodging, and seven-element synergies, you can describe spells in plain language inside the workshop—an LLM (or the built-in zero-token compiler) emits deterministic spell scripts verified inside a network-less, filesystem-less sandbox before equipping them to your hotbar. Gameplay stays locked at 30 Hz inside a local Browser Worker with zero remote LLM stalls.

- **Instant Browser Demo**: [https://sqxart.github.io/ashwood-outpost/](https://sqxart.github.io/ashwood-outpost/) (runs 100% client-side via Browser Worker + IndexedDB, includes 170 verified spells, zero-token offline/tag crafting, and optional local Ollama hookup)
- **Open-Weight Spellcrafting Models (GGUF)**: `Qwen3-4B-RFT` and `Qwen3-14B-RFT` fine-tuned via dual-aim QuickJS sandbox rejection sampling (**98.95%** heal-assisted pass rate across 190 zero-leak prompts)

<table>
  <tr>
    <td width="33%"><img src="./docs/screenshots/v59-dual-spell-circles.jpg" alt="Chrono Gear Dial and Wind Deflection Ring active simultaneously" width="100%"></td>
    <td width="33%"><img src="./docs/screenshots/v59-repel-deflection.jpg" alt="Real-time projectile deflection with the wind ward ring" width="100%"></td>
    <td width="33%"><img src="./docs/screenshots/v59-spell-hall-170.jpg" alt="Spell Hall with 170 sandbox-verified spells" width="100%"></td>
  </tr>
  <tr>
    <td align="center"><sub>Bullet-time dial + deflection ward</sub></td>
    <td align="center"><sub>Real-time projectile parry</sub></td>
    <td align="center"><sub>Spell Hall · 170 verified spells</sub></td>
  </tr>
</table>

## Run the Fine-Tuned Spellcrafting LLM Locally (Ollama)

Trained against the exact runtime contract (12 deterministic primitives, 7 elements, 27 self-buffs, 7 enemy states, and Forbidden Workshop mode), filtered in both north and east aim orientations inside QuickJS:

```bash
# Recommended mainstream GPU (4-6 GB VRAM, ~269 tok/s, 98.95% R2+heal on 190 blind tests)
OLLAMA_ORIGINS=* ollama run hf.co/sqxart/ashwood-spell-4b-rft-gguf:Q6_K

# Flagship GPU (16 GB+ VRAM, 87.89% R1 raw pass, 0/0 dual-aim drops)
OLLAMA_ORIGINS=* ollama run hf.co/sqxart/ashwood-spell-14b-rft-gguf:Q6_K
```

Open the [live demo](https://sqxart.github.io/ashwood-outpost/) or your local server, expand **Spell Workshop → Local Model / External AI Bridge**, and click **Probe local Ollama**. The client automatically ranks `ashwood-spell*` models first and applies `repeat_penalty=1.05` with thinking disabled.

| Model Repo | Size | 190-Test Raw Pass (R1 / R2) | With 0-Token Heal (R1 / R2) | Notes |
|---|---:|---:|---:|---|
| [`ashwood-spell-4b-rft-gguf`](https://huggingface.co/sqxart/ashwood-spell-4b-rft-gguf) (`Q6_K`) | 3.1 GiB | 84.74% / 90.53% | **97.89% / 98.95%** | **21x smaller** than 32B baseline, ~269 tok/s |
| [`ashwood-spell-14b-rft-gguf`](https://huggingface.co/sqxart/ashwood-spell-14b-rft-gguf) (`Q6_K`) | 11.3 GiB | **87.37% / 93.68%** | **97.89% / 98.95%** | **0/0** dual-aim drops, 67.0% 3+ primitive density |
| Zero-shot `Qwen2.5-Coder-32B-Instruct` BF16 | 65.0 GiB | 49.47% / 64.21% | 83.68% / 89.47% | Reference baseline (21.1 tok/s) |

*(With `repeat_penalty=1.05`, JSON parse validity reaches `100%` on both RFT checkpoints.)*

## Highlights

- **Sandboxed AI Spellcrafting**: Create, revise, reforge, or fuse two elements into a new spell. Generated code executes exclusively inside an isolated QuickJS WASM runtime with deterministic tick budgets, primitive limits, and automated multi-scenario trials ([CONTRACT.md](./CONTRACT.md)).
- **170 Verified Built-in Spells**: Filter by element, tier, tag, or source; test spells immediately inside the four-zone practice range without overwriting your loadout; export shareable `AW1:` codes or self-contained skill cards.
- **Zero-Token Offline Compiler & Multi-Tag Builder**: A `<30 KB` browser-side intent compiler and 5-row multi-select tag composer (dual-element fusion, mutually exclusive effects, and Forbidden Workshop toggle unlocked past T1) work completely offline with zero API keys.
- **Multi-Floor Ruins & Roguelite Loop**: T1–T5 vertical trials, procedurally assembled 7-room expeditions (52 architectural pieces, 7 mechanisms, 3 boss sanctums), dynamic encounter director with themed squads, persistent streamed worlds, and an endless Abyss spiral.
- **Three Weapons & 36 Relics**: Switch between longsword, greatsword, and rapier with companion/turret resonance chips.
- **Dual Runtime Modes**: Browser Worker + IndexedDB client-side mode for zero-backend static hosting, plus an authoritative Node.js + `SQLite WAL` server mode with per-visitor isolation and quota guards.
- **Combat Telemetry & Zero-Cost Refactor Loop (V6.0)**: Track room and run damage breakdown, hit rate, DPC/DPM, mana/cooldown blocks, and top incoming threats inside the workshop (`K` key shortcut). Revise/refactor spells at zero cost with a collapsible 6-operator quick drawer, one-click parent rollback, lineage folding that preserves chip bindings, a 10s clockwise countdown hot-swap bar for background AI jobs, and defeat-summary retry flows.

## Local Quick Start

- **Requires**: Node.js `24+` (built-in `node:sqlite` and native test runner)

```bash
git clone https://github.com/sqxart/ashwood-outpost.git
cd ashwood-outpost
npm install
npm start
```

Open `http://127.0.0.1:63941/` in your browser. No API key is required to play all modes, browse 170 spells, use the zero-token compiler, or import `AW1:` share codes.

### Optional Cloud LLM Providers & Docker

Copy `.env.example` to `.env.local` (gitignored) and set `ASHWOOD_PROVIDER` alongside its matching key (`dashscope`, `openai`, `deepseek`, or `qianwen-plan`), or configure **BYOK** directly in the workshop when running the server mode.

```bash
# Local container (127.0.0.1:63941)
cp .env.example .env
docker compose up --build

# Public HTTPS with Caddy (requires Docker Compose v2.24+)
docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build
```

## Controls

| Key | Action |
|---|---|
| `WASD` / Arrows | Move (`Shift` sprint, `Space` dodge) |
| Left Click / Move / Wheel | 3-hit melee combo, aim, camera zoom |
| `Q` / `E` / `1`–`4` | Cast spell (hold `0.55s` or spend 3 Focus stacks to overcharge) |
| `V` | Cast borrowed trial manual |
| `F` | Interact / trigger shrine / revive companion |
| `R` / `K` / `M` | Open Spell Workshop / view combat telemetry / return to camp |
| `T` / `G` / `C` | Tactical pause / hover inspect / reset camera |
| `Tab` | Minimal HUD toggle |
| `H` / `Esc` | Help & controls |

## Testing & Builds

```bash
npm test                                    # Full unit test suite
node scripts/scan-public-compliance.mjs     # Compliance & leak scan
node scripts/build-toy.mjs --pages          # Zero-backend static build (dist-pages/)
node scripts/build-toy.mjs                  # Static single-file-hostable bundle (dist-toy.zip)
```

## Documentation

- [CONTRACT.md](./CONTRACT.md) — Spell runtime contract, 12 primitives, elements, and budget rules
- [CONTEXT.md](./CONTEXT.md) — Domain glossary and naming conventions
- [CHANGELOG.md](./CHANGELOG.md) — Public release history
- [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) — 30 Hz sync, Browser Worker, rendering layers, and isolation model
- ADRs (`docs/adr/`): [0001](./docs/adr/0001-server-authoritative-movement-and-session-handoff.md) · [0002](./docs/adr/0002-per-visitor-sqlite-sandbox-and-ai-quota.md) · [0003](./docs/adr/0003-generalized-caster-and-dual-track-ai-evolution.md) · [0004](./docs/adr/0004-isomorphic-piece-port-and-modifier-hooks.md)
- [docs/AUDIO-PROVENANCE.json](./docs/AUDIO-PROVENANCE.json) — Audio licensing and SHA-256 provenance manifest

## License

- **Source code**: [MIT License](./LICENSE)
- **3D models, textures, art, audio & fonts**: [ASSETS-LICENSE.md](./ASSETS-LICENSE.md) (original art/music CC BY-NC 4.0, third-party SFX CC0 1.0, Saira font SIL OFL 1.1)
- **Third-party dependencies**: [THIRD_PARTY_LICENSES.md](./THIRD_PARTY_LICENSES.md)
