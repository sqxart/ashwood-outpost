# Runtime v3 — layered spatial contract (spaceVersion:2)

Set ability metadata `spaceVersion:2` for all new and revised modules. `x`/`y` are horizontal world coordinates; `z` is absolute world height (`ground=0`, `upper=4`, `basement=-4`). Surfaces, stairs, walls, rays, movement, target acquisition, projectiles, effects and saves use layered 3D geometry. `view.dt` and `event.dt` match the actual simulation step, which may differ from `0.05` seconds in the live server. All spatial rules, primitives, elemental interactions, and settlement limits are complete in this contract — call `write_module` directly without calling `read_runtime` on engine files.

`view.hero` always refers to the **current active caster entity** (the player hero, or an allied Field Maintainer / Sentry Anchor driving a Resonance Chip — do not read `view.player`). Relative offsets (`dx`/`dy`), cast range, line-of-sight, `shield`, `lastHit`, and owned `bolts` are all anchored on `view.hero`.

`view.hero`, `view.target`, enemies and objects include `z, surfaceId, layer`. `view.space` exposes nearby surfaces (`rect, holes, z, zEnd` for slopes), walls (`rect, z1, z2`) and stair links. Only visible enemies and objects are observed; solid floors/walls block, while windows, stair holes and terrace edges permit rays. Compare `z` as well as `x/y` for surface area selection; different `surfaceId`s can be adjoining coplanar surfaces. A field on one floor does not damage another floor. The captured target remains bound to its initial surface even if the caster changes floors. Control, slow, burn, and vulnerability come from actual element mechanics (see Elemental Effects below), not custom `status` attributes.

Projectile `z` is a RELATIVE height above the caster surface for `dx/dy` spawn, or above the captured target surface for absolute `x/y` spawn. `worldZ` supplies an explicit absolute height (`-20..32`), overriding `z`. Output, observation, and impact `z` are always absolute. Actual floors, ceilings, stairs and walls stop projectiles; impacts include `kind:'ground'|'wall'|'target'` and `surfaceId`. A falling projectile can hit a roof instead of a lower floor. Target height uses the body's absolute vertical extent.

For `marker`/`field`/`burst`, omit `surfaceId` to bind to the target's captured surface; supplying `surfaceId` selects a real supporting surface at that `x/y`. A burst from an impact uses the actual impact height. Fields damage only targets on the same elevation and unobstructed surface. `field.exposure:'sky'` additionally requires open sky at each affected target's point (use for rain-style sky effects; without it, indoor flames/storms are permitted). All-target filters in module code must obey `z`/surface, not merely 2D radius. `status.surfaceId` optionally constrains a target to that surface's elevation; once attached, the status stays with the target across floors. Legacy `spaceVersion:1` modules observe only their captured target's elevation.

Unloaded chunks and inactive worlds freeze simulation time cleanly: programs, private `memory`, statuses, effects and remaining lifetimes resume without offline damage or duplicated callbacks. `view.time` remains continuous for each program, and `event.elapsed` tracks the cast's own active time. No external model call happens during gameplay.

## Local trials

Use `run_trial` with `scene:"outpost"`, `hero:{x,y,z}`, `target:{x,y,z}`, `enemies:[{id,x,y,z,hp,...}]`, optional `walls:[[gx,gy],...]` (integer cells inside `x:0..29, y:0..25`), optional `extraCasts:[{time,target?,aim?}]` (up to 4 extra casts at strictly increasing `time` in `0.1..24` obeying real cooldown and active duration, with extra mana provided), and `checks`/`assertions`. In `scene:"outpost"`, supplied `walls` materialize on the hero's starting floor (`z1: floorZ - 0.2, z2: floorZ + 3.8`) inside a synthetic `trial-walls` 3D structure (avoid overlapping units, stairs, or floor holes).

Outpost geometry reference:
- Hall `x:6..26, y:0..20, z:0`; Upper `x:6..26, y:0..20, z:4`; Terrace `x:12..26, y:20..26, z:4` (open sky); Basement `x:6..26, y:0..20, z:-4`; Roof `z:8`.
- West ramp `x:7..10, y:4..16` (upper `y:4` ↔ hall `y:16`); East ramp `x:22..25, y:4..16` (basement `y:4` ↔ hall `y:16`); Rear tunnel `x:26..34, y:4..8, z:-4` → outside ramp `x:30..34, y:8..20`.
- South doors: ground `x:14..18, y:20`, upper `x:17..21, y:20`. East window: `x:26, y:7..12` (rays between `floor+0.55` and `floor+2.5`).
- Floor holes exactly cover stairs; pick trial positions away from holes unless testing stairs. `restoreAt` compares the full serialized continuation. No explicit `scene` runs the legacy flat arena (`walls` in `x:0..29, y:0..21`).

# Programmable ability runtime

The host runs `function step(view,event,memory)` in an isolated JS runtime and expects `{ops:[],memory:{}}`. Standard JS, `Math`, loops and JSON-serializable state are supported (no filesystem, network, imports, timers, `eval`, or async). Private `memory` starts empty per cast, persists across invocations, and survives save/restore. All conditions, trajectories, target selection, timing, and multi-stage composition live in your module code.

## Ability metadata

`{spaceVersion:2,name:"星火涌流",description:"在目标区域释放一道短暂滞留的火焰冲击，点燃范围内敌人并持续灼伤。",manaCost:16,cooldown:6,duration:4,source:"function step(view,event,memory){...}"}`

- **Tier 1**: `manaCost` `8..35`, `duration` `0.1..4` seconds.
- **Tier 2+**: `manaCost` `8..60`, `duration` `0.1..16` seconds.
- **Cooldown**: `3..16` seconds.

Keep `name` and `description` in natural Chinese without `"中文："` prefixes or API/code jargon, accurately reflecting the implemented behavior. When the player's request is concise or poetic, naturally round out the combat feel (e.g., sensible timing, clean visual cues, solid element pairing) and record concrete numeric/lifetime choices in `assumptions`.

## Observation and events

`view = {time, dt, tier, hero:{x,y,z,surfaceId,layer,hp,maxHp,mana,shield,focusStacks,focusRemaining,enchant,lastCast,lastHit}, aim:{x,y}, target:{x,y,z,surfaceId,layer,id}, enemies:[{id,kind,x,y,z,surfaceId,layer,hp,windup,statuses}], objects:[{id,kind,x,y,z,surfaceId,layer,hp,statuses}], bolts:[{tag,x,y,z,surfaceId,vx,vy,vz,gravity}], remainingPower, space, knownWalls:[[x,y],...]}`

- `aim` is the normalized direction captured at cast. `target` is the absolute position captured at cast (clamped to bounds and tier range: `8` at Tier 1, `16` at Tier 2+), with `target.id` set when a valid visible entity was selected. To track a moving enemy across ticks, re-locate its `id` in current `view.enemies` / `view.objects`.
- `enemies`/`objects` contain currently visible live entities (within `9`/`8` at Tier 1, `18` at Tier 2+). `bolts` lists only projectiles owned by this cast.
- Each entity's `statuses` lists `{id, key, label, element, dps, remaining, abilityId}` for active generated statuses.

`event = {type:'cast'|'tick'|'impact', elapsed, dt, hits?:[{tag, kind:'target'|'ground'|'wall', targetId?, targetKind?, x, y, z, surfaceId?, damage}]}`

- `cast` fires once at `elapsed=0`; `tick` follows simulation `dt` until `duration` ends.
- `impact` delivers actual collisions after movement (even if the target died or the projectile expired on hit). Ground impact (`kind:'ground'`) deals `0` direct damage and serves as a trigger/anchor for bursts or secondary effects; wall hits (`kind:'wall'`) also trigger `impact`. Lifetime expiry removes projectiles without an `impact`.
- Surviving projectiles continue delivering `impact` callbacks after `duration` ends, unless the module emits `{type:'end'}`.
- Generate unique `tag`s for simultaneously live projectiles and store dynamic state/counters/flags in `memory`.

## Limits and settlement

- Up to **20 operations** per invocation; an invalid operation rolls back that invocation atomically.
- Casting consumes `manaCost` once. Total effect power budget for the entire cast is **`manaCost * 2`** (`remainingPower` tracks remaining budget). Overcharge (`>=0.55s` hold or 3 focus stacks) boosts total power budget to `manaCost * 2 * 1.35`, burst/field/beam area `x1.25` (beam width), and burst/field/beam/status-consume damage `x1.35`, while primitive cost checks still evaluate base values.
- `steer`, `despawn`, `marker`, and `field` tagged updates cost `0` power. Missing targets/projectiles or blocked line-of-sight on spawn simply skip (`return false`) without aborting the cast. Every source revision stops previous active behavior cleanly.

## Generic operations available at both tiers

- **`projectile`**: `{type:'projectile', tag:'p1', dx:0, dy:0, vx:8, vy:0, damage:8, life:3, radius:.17, element:'fire', pierce:false, z?:.6, vz?:0, gravity?:0, worldZ?, collision?:'targets'|'ground', ignoreWalls?:false}`
  Spawns relative to `view.hero` via `dx/dy` (`hypot <= 2.5`), or at absolute `x,y` within cast range (`8`/`16`) and line of sight (or from a special anchor). Ground speed `<= 12`, `damage` `1..14`, `radius` `0.1..0.4`, `life` `0.2..8` (Tier 1) / `0.2..12` (Tier 2+). Max `12`/`32` live owned projectiles at Tier 1/2+. Power cost: `damage`, or `damage * 1.6` when `pierce:true`.
  Optional vertical motion: relative `z` `0..12` (default `0.6`), `vz` `-12..12`, `gravity` `0..20`. Projectiles above `z=1` fly over ground-level targets; descending through ground surface emits a single `ground` impact. `collision:'ground'` disables target hits so it travels strictly to landing.
- **`steer`**: `{type:'steer', tag:'p1', vx:0, vy:8, vz?:0}` — updates velocity of an owned live projectile (`hypot(vx,vy) <= 12`, `vz` `-12..12`). Costs `0`.
- **`despawn`**: `{type:'despawn', tag:'p1'}` — removes an owned projectile silently. Costs `0`.
- **`marker`**: `{type:'marker', tag:'area', x:12, y:14, radius:2, duration:1, element:'fire'}` — displays a ground ring within cast range & LOS. `radius` `0.1..3` / `0.1..6`, `duration` `0.05..16`. Reusing `tag` updates in place; max `12` live markers. Costs `0`.
- **`burst`**: `{type:'burst', x:12, y:14, radius:1.5, damage:10, element:'fire', impulse?:0, surfaceId?}` — instant area hit within cast range & LOS, or at an `impact` / friendly `decoy` anchor. `radius` `0.3..3` / `0.3..6`, `damage` `1..18`, `impulse` `-3..3` (positive knocks back, negative pulls to `>=0.35m` and interrupts windup/rush). Cost: `damage * (1 + radius * 0.6) + abs(impulse) * (1 + radius * 0.4) * 2.5`.
- **`beam`**: `{type:'beam', x1?, y1?, x2, y2, width?:.25, damage, push?:0, element?:'fire', surfaceId?}` — instant line strike truncated by solid walls. Origin defaults to `view.hero` (custom `x1,y1` within `2.5m`, or at a special anchor / within `0.5m` of a live owned projectile). Length `0.2..range`, `width` `0.15..0.8`, `damage` `1..14`, `push` `-2..2`. Cost: `damage * (1 + rawLength * 0.06 + width * 0.6) + abs(push) * 1.5`.
- **`end`**: `{type:'end'}` — halts future `tick` and `impact` callbacks for this cast (existing projectiles/fields finish naturally).

## Additional tier 2 operations

- **`field`**: `{type:'field', tag?, x:12, y:14, radius:1.5, damage:3, duration:3, vx?:0, vy?:0, pull?:0, exposure?:'surface'|'sky', element:'fire', surfaceId?}`
  Creates a sustained zone (`radius` `0.3..6`, `damage` DPS `1..5`, `duration` `0.5..4`, speed `<= 10`, `pull` `0..4`). Cost: `damage * duration * (1 + radius * 0.5) * (1 + (pull||0) * 0.25)`.
  With `tag` (`1..32` chars), re-emitting `field` with the same `tag` in the same cast updates `x/y`, `vx/vy`, and `pull` for `0` extra power without extending duration or changing DPS.
- **`status`**: `{type:'status', targetId, key:'mark', label?:'印记', element?:'fire', damage:2, duration:3, effect?, executeThreshold?, surfaceId?}` or `{type:'status', targetId, key:'mark', consume:true}` — optional `effect`: `charm` (turns enemy against nearby enemies), `volatile` (corpse explosion on death), `contagion` (spreads active statuses on death), `link` (shares `65%` damage with same-key linked enemies), `stun` (full stun), `execute` (instant kill below `executeThreshold`, default `0.2`, boss/elite halved), `weaken` (`40%` / forbidden `75%` enemy damage reduction). When `effect` is supplied, `damage:0` is allowed.
- **`field.reflect`**: optional `reflect:true` turns enemy projectiles inside the field back as `team:'hero'` bolts (`x1.4` speed).
  Attaches periodic damage (`damage` DPS `0.1..5`, `duration` `0.1..8`, `key` `1..32` chars) to a visible target within `range + 2` (max `16` active generated statuses per target). Base cost: `damage * duration`.
  Reapplying the same `abilityId + key` on a live status smoothly upgrades/extends it in place: `nextDps = max(oldDps, dps)`, `newExpiry = max(oldExpiry, now + duration)`, and updates `element`/`label`, charging only the positive budget difference `max(0, nextDps * (newExpiry - now) - oldDps * (oldExpiry - now))` (if neither DPS, duration nor element changes/extends, it returns `false` at `0` cost).
  With `consume:true`, removes an existing live `abilityId + key` status for `1` power (if absent, costs `0` and skips), triggering `status-expired (reason:'consumed')` and an instant burst of `remainingSeconds * dps * 1.25` (overcharge `x1.35`) of the status's element.
- **`push`**: `{type:'push', targetId, dx:1, dy:0, force:2}` — moves a visible target within `range` (`force` `0.2..3`), interrupting windup/rush. Cost: `force * 0.8` when `force <= 0.6`, else `force * 2`.
- **`shield`**: `{type:'shield', amount:15, duration:3}` — grants `view.hero` damage-absorbing shield (`amount` `1..30`, `duration` `0.5..6`, cap `shieldCap` default `40`). Cost: `amount * 0.8`.
- **`decoy`**: `{type:'decoy', x, y, duration:4, radius?:.3, element?:'plant', surfaceId?}` — places a `24HP` elemental totem entity (`duration` `2..8`, `radius` `0.3..1.2`) that draws nearby enemy aggro within `6m`, blocks movement, and acts as an independent emission anchor. Cost: `6 + max(0, radius - 0.3) * 6`.
- **`buff`**: `{type:'buff', kind, amount?, duration?:12, element?, maxStacks?}` — grants a hero self-buff (`duration` `0.5..30` regular / `0.5..120` forbidden). Same `kind` takes the higher intensity and refreshes duration. Supported `kind`s: `empower` (damage mult), `haste` (move speed), `rapid` (cooldown & melee speed), `manaRegen` (MP/s), `area` (burst/field/beam area), `regen` (HP/s), `lifesteal` (enemy damage healed), `ward` (damage reduction), `thorns` (reflect damage), `undying` (lethal HP lock + invuln), `chrono` (enemy & enemy-bolt slow), `stealth` (drop aggro + ambush crit), `overdrive` (poise + focus + enchant), `echo` (delayed free recast), `multishot` (extra side projectiles), `homing` (auto-steer projectiles), `ricochet` (wall/target bounces), `bloodpact` (cast with HP + damage mult), `phase` (dash burst & faster recharge), `stack` (in-run on-kill damage stack; cleared on camp/retry; regular cap `50`, forbidden uncapped), `rewind` (snapshot anchor; restores position/HP/mana on expiry or lethal hit before `undying`), `clone` (spawns homing offset shadow bolt on cast/sword attack), `absorb` (stores taken/shielded damage and releases AoE burst + mana refund on next cast/sword hit), `prism` (allows single-slot elemental resonance), `auraRepel` (repels nearby enemies & reflects enemy projectiles), `levitate` (immunes corrosive mist, enemy ground fields, root/chill), `fortune` (extra supply drop, scaled pickup heal/mana & salvage rewards).
- **`shift`**: `{type:'shift', x, y, mode?:'blink'|'dash', surfaceId?}` — moves the player hero (`0.5..6m`, up to `2` shifts per cast; `dash` checks all 12 movement steps for collisions and gaps before spending power. A blocked dash skips only this operation (returns `false`) and spends no power budget. A successful dash grants `0.25s` invulnerability). Cost: `4 + actualDistance * 0.8`.
  If the exact destination grazes a same-layer wall edge or obstacle rim without crossing through a wall, runtime automatically snaps/slides to the nearest unobstructed point along the line of sight back toward `view.hero` and bills the actual distance; cross-wall, cross-floor, or deep-in-obstacle targets still fail atomically.

## Runtime v3 & v4 synergy notes

- **Seven Elements & Native Hit Effects**: `ELEMENTS = ['fire','wind','lightning','ice','plant','space','shadow']` (default `'fire'`). `status` ops accept ONLY `{type:'status', targetId, key, label?, element?, damage, duration, surfaceId?}` (or `consume:true`) and apply their `element` on each damage tick — do NOT invent unsupported keys like `slow` or `vulnerable`.
  - `fire`: bursts flammable barrels (`16` AoE + `3` DPS fire zone); pair with `status(element:'fire')` for burning DoT.
  - `ice`: chills (`2.5s`, enemy action speed `x0.62`) on every hit (`field`/`status` ticks included); a 2nd ice hit while chilled freezes (`0.9s` immobilize & interrupt).
  - `plant`: roots target (`1.5s` immobilize & interrupt).
  - `shadow`: applies `4s` vulnerability (`x1.25` all non-fall incoming damage) and pierces `shadow-core` shields. Use `element:'shadow'` on a `status`/`burst`/`field` when damage amplification / "易伤" is requested.
  - `lightning`: chains `30%` damage to nearest unobstructed target within `2.8m` on the same surface.
  - `wind`: slight non-periodic knockback (`0.12m`) & interrupts windup/rush (note: periodic `field`/`status` ticks do not push).
  - `space`: pulls targets `<=0.35m` toward AoE center (`burst`/`field` origin).
- **Special Emission Anchors**: In an `impact` event, exact hit coordinates (`< 0.15m`), or any live friendly `decoy` (`< 0.5m`), can serve as the origin `x,y` for `projectile`, `burst`, `field`, or `beam`, exempting range & LOS checks from `view.hero` and inheriting anchor height/surface. `beam` can also originate within `0.5m` of any live owned `projectile`.
- **`projectile.ignoreWalls:true`**: ignores solid walls within `2.8m` horizontally of its spawn anchor (floors/ceilings and distant walls still block).
- **`view.hero.lastHit`**: `{time, amount}` of the latest hit since cast start that passed invulnerability frames (including fully shield-absorbed hits), or `null`.
- **Tracking & Multi-Shot Budget**: In `tick`, re-locate target `id` in current `view.enemies` (guard against null/dead targets) and normalize velocity for `steer` so `hypot(vx, vy) <= 12`. For barrages or multi-stage combos, keep `count * damage * (pierce ? 1.6 : 1) <= manaCost * 2` so no operation rolls back atomically.
- **Counter-Hit Edge**: Compare `view.hero.lastHit?.time` against `memory.lastReactAt` to trigger shield-counter bursts once per hit rather than repeating every `tick`.
- **Tier 1 Boundary**: `tier === 1` permits only the 7 generic ops (`projectile`, `steer`, `despawn`, `marker`, `burst`, `beam`, `end`) with `manaCost <= 35` and `duration <= 4`; do not emit tier 2 ops (`field`, `status`, `push`, `shield`, `decoy`, `shift`) at Tier 1.
- **Dual-Hit Freeze vs Single-Hit Ice**: A single `ice` hit only chills; trigger `>= 2` separate `ice` hits (e.g., `projectile` + `burst`, or `field`/`status` ticks) to freeze, and avoid `ice` when the player asks for pure damage without freeze/chill.
- **Slots & Resonance**: Slots `Q/E/1/2/3/4`. Different elements cast from different slots within `2.5s` trigger elemental resonance (`fire+wind`, `lightning+ice`, `plant+fire`, `shadow+lightning`, or mana-restoring pulse).
- **Trial & Submit Flow**:
  - `write_module` already runs both `automaticSuite` and `behaviorCheck` (multi-target hit/damage/displacement check). **When both pass, call `submit_module` immediately** unless the ability specifically relies on multi-cast `extraCasts` or custom outpost elevation/walls. Avoid unnecessary custom `run_trial` scenarios that invent invalid enemy coordinates or internal fields.
  - Available `report.metrics`: `manaSpent`, `totalDamage`, `damageByTarget`, `damageTicksByTarget`, `damageDurationByTarget`, `statusDamageByTarget`, `statusesAppliedByTarget`, `statusesRefreshedByTarget`, `statusExpirationsByTarget`, `hits`, `uniqueTargetsHit`, `totalSpawned`, `remainingProjectiles`, `remainingActive`, `remainingFields`, `burstCount`, `groundImpacts`, `heroDistanceMoved`, `heroHp`, `heroShield`, `defeated`, `elapsed`, `restoreMatches`. `trace[i].enemies` exposes `{id,x,y,z,surfaceId,hp,statuses}` only (no raw `chillUntil`/`burnUntil` fields).
