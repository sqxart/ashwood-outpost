# ADR-0001: Server-Authoritative 30Hz Movement and Single-Owner Session Handoff

Status: accepted

We keep 30Hz server-authoritative simulation (`Math.min(0.1, elapsed)`), bounded input durations with monotonic sequence acknowledgements, and single-queue client prediction/replay in `src/movement.mjs` rather than sending client coordinates or adding a second smoothing loop. Physical key/mouse actions claim the latest observed movement session owner, while idle/observer browser tabs emit zero movement commands and immediately discard their unaccepted replay queue when displaced.

Alternatives such as `clientPath`/`posRev` coordinate overrides or multi-tab shared control caused severe desync, frozen server poses, and chunk-streaming stalls when an idle duplicate tab remained open. Keeping one canonical pose for both hero and camera guarantees zero reverse frames and deterministic combat hitboxes across single-page and multi-page usage.
