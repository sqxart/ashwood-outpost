# ADR-0003: Generalized CasterContext and Dual-Track AI Evolution

Status: accepted

Spell observation and primitive execution (`observation()` and `createSpellExecutor`) are decoupled from `w.player` through an explicit `CasterContext` (`hero | companion | anchor | nemesis`) supporting resonance-chip allies and spell-sampling enemies while preserving atomic state rollback (`cloneSpellState` / `commitSpellState`). NPC and anchor contexts forbid `shift` displacement; the Ashwood Defector nemesis enforces a 1.0s visible ground telegraph, `0.45x` player damage throttling, and strips hard crowd-control or forced displacement against the player.

Both maintenance protocol upgrades (`v1 -> v2`) and Tier 4 world blueprints (`build(seed, api)`) run on a dual-track model: deterministic local fallbacks execute at 0ms so gameplay never stalls on network I/O, while background Worker Coding Agents compile, sandbox-verify, and atomically hot-swap evolved scripts with persisted diffs and trial traces. We rejected blocking combat on live LLM round-trips or running multi-bot external play proxies, keeping real-time AI authoring centered on world rules and ally/defender synergy.
