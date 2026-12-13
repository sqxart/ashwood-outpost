# ADR-0004: Isomorphic Piece+Port Geometry and Unified Modifier/Encounter Hooks

Status: accepted

To avoid building throwaway hardcoded maps for Raid `R` and the persistent world while guaranteeing an upgrade path to larger piece catalogs, the 3 baseline area ruin templates are constructed via a standardized `Piece + Port` 3D assembly protocol (initial 9 core pieces, first phase restricted to `0° / 180°` orientation because `src/space.mjs` currently interpolates stair heights along the Y axis) verified by automatic graph reachability (`src/space.mjs` surfaces and links without requiring triggers/lifts as mandatory paths). Existing `T1–T5` `outpostBlueprint` coordinates remain untouched so the baseline trial tests stay intact, and chunk generator versions (`greywood-layers-1` vs `-2`) are frozen per-chunk in SQLite (`chunk_gen`) so existing persistent worlds never mutate retroactively.

Similarly, player, anomaly, and future relic adjustments share a split `Modifier` model (`staticModifiers` cached on loadout change and `zoneModifiers` recomputed per tick into `p.zone` for client prediction parity via `speedScale`). Rejecting one-off per-ruin coordinate builders and hardwired upgrade formulas ensures expanded piece orientations/DAG assembly, multi-tier affix relics, and challenge rooms can be implemented purely as additive modules.
