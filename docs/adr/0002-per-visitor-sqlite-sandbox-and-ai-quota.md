# ADR-0002: Per-Visitor SQLite Sandbox Isolation and AI Quota Gateway

Status: accepted

For public web deployment, `SessionHub` isolates each visitor onto its own `data/players/<key>/worlds.sqlite`, `research.json`, and `generated/` directory with lazy disk materialization (first GET issues a cookie in memory; disk creation happens only on first mutable state action), 15-minute idle hibernation (`save -> wal_checkpoint(TRUNCATE) -> close`, gated on `refs === 0 && jobs.runningOrQueued === 0`), and on-demand 30Hz ticking only while active gameplay POSTs arrive. Local `127.0.0.1` / `localhost` access without `ASHWOOD_MULTIUSER=1` continues mounting the root `data/` store directly to preserve local single-player saves and test tooling.

We rejected rewriting all SQLite tables, `WorldStore`, `Profile`, and `Research` with composite multi-tenant user primary keys because the schema migration risk across the existing test suite is high. Instead, global daily token/job budgets, per-IP registration/job throttling, three-phase idempotent quota reservation (with maintenance `v2` funded from a dedicated evolution pool rather than visitor quota), Origin/Cookie hardening, and a serialized Worker semaphore prevent cross-player interference and public API abuse.
