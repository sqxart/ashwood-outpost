/** 2D 屏幕水平血条浮层：固定水平不随模型旋转，高对比双层受击灰白缓降条与护盾条。 */

const BAR_KINDS = new Set(['rusher', 'ranger', 'elite', 'defector', 'companion', 'spore-nest', 'brood-sac', 'decoy']);

function rankOf(entity) {
  if (entity.boss || entity.kind === 'defector') return 'boss';
  if (entity.kind === 'elite' || entity.elite || (['rusher', 'ranger'].includes(entity.kind) && (entity.baseMaxHp ?? entity.maxHp) >= 100)) {
    return 'elite';
  }
  return 'normal';
}

function showsBadge(entity) {
  const rank = rankOf(entity);
  if (rank === 'boss' || rank === 'elite') return true;
  if (!['rusher', 'ranger', 'spore-nest', 'brood-sac'].includes(entity.kind)) return false;
  return Boolean(entity.ward || entity.spellAffixes?.length || entity.nativePrimitive?.label || entity.nativePrimitive || entity.sampledSpells?.length);
}

/** 根据实体定位与当前渲染结果，创建屏幕水平血条控制器。 */
export function createHpBarsOverlay({ doc = globalThis.document, scene } = {}) {
  const worldHud = doc?.getElementById?.('worldHud') ?? null;
  let host = null;
  if (worldHud) {
    host = doc.createElement('div');
    host.id = 'v4HpBars';
    host.className = 'v4-hp-bars';
    host.setAttribute('aria-hidden', 'true');
    const enemyBadges = doc.getElementById?.('enemyBadges');
    if (enemyBadges && enemyBadges.parentElement === worldHud) {
      worldHud.insertBefore(host, enemyBadges);
    } else {
      worldHud.append(host);
    }
  }

  const bars = new Map();
  let lastSyncMs = null;

  function makeBar(id) {
    const root = doc.createElement('div');
    root.className = 'v4-hp-bar';
    root.dataset.entityId = id;
    const lag = doc.createElement('i');
    lag.className = 'v4-hp-lag';
    const fill = doc.createElement('i');
    fill.className = 'v4-hp-fill';
    const ticks = doc.createElement('span');
    ticks.className = 'v4-hp-ticks';
    const shield = doc.createElement('i');
    shield.className = 'v4-hp-shield';
    shield.hidden = true;
    const meta = doc.createElement('span');
    meta.className = 'v4-hp-caster-meta';
    meta.hidden = true;
    const nativeBar = doc.createElement('i');
    nativeBar.className = 'v4-hp-mini is-primitive';
    nativeBar.hidden = true;
    const sampledBar = doc.createElement('i');
    sampledBar.className = 'v4-hp-mini is-sampled';
    sampledBar.hidden = true;
    meta.append(nativeBar, sampledBar);
    root.append(lag, fill, ticks, shield, meta);
    host?.append(root);
    return {
      root,
      lag,
      fill,
      shield,
      meta,
      nativeBar,
      sampledBar,
      ratio: null,
      trail: null,
      holdUntil: 0,
      role: '',
      rank: '',
      ticksClass: '',
    };
  }

  function removeBar(id) {
    const entry = bars.get(id);
    if (!entry) return;
    entry.root.remove();
    bars.delete(id);
  }

  /** 清空当前可见血条（用于退出世界态或卸载）。 */
  function clear() {
    lastSyncMs = null;
    for (const id of [...bars.keys()]) removeBar(id);
  }

  /** 每帧依据 3D 实体的实际投影坐标与掉血停顿插值刷新所有 2D 水平血条。 */
  function sync(nowMs = performance.now(), snapshot = null) {
    if (!host || !scene?.project || !scene?.dynamic || !snapshot?.world || snapshot.location !== 'world') {
      if (bars.size) clear();
      return;
    }
    const paused = Boolean(snapshot.world.paused || snapshot.world.tacticalPaused);
    const dt = lastSyncMs == null ? 0 : Math.min(0.1, Math.max(0, (nowMs - lastSyncMs) / 1000));
    lastSyncMs = nowMs;

    const canvas = scene.canvas;
    const width = scene.canvasRect?.width || canvas?.clientWidth || canvas?.width || 1280;
    const height = scene.canvasRect?.height || canvas?.clientHeight || canvas?.height || 720;
    const desired = new Set();

    for (const [id, entry] of scene.dynamic.entries()) {
      const e = entry?.e;
      const g = entry?.g;
      if (!e || !g || !g.visible) continue;
      if (!BAR_KINDS.has(e.kind) && !g.userData?.isEnemy && !g.userData?.isCompanion) continue;
      if (!Number.isFinite(e.hp) || !Number.isFinite(e.maxHp) || e.maxHp <= 0 || e.hp <= 0) continue;

      const scaleY = Number.isFinite(g.scale?.y) ? g.scale.y : 1;
      const badgeBelow = showsBadge(e);
      const localHpY = Number.isFinite(g.userData?.hp?.position?.y) ? g.userData.hp.position.y : (e.elite || e.boss || e.kind === 'defector' ? 2.08 : 1.95);
      const worldHeight = (badgeBelow ? Math.max(2.35, localHpY) : localHpY) * scaleY;
      // 动态组挂在世界场景下，位置已包含本帧的移动插值与地面高度。
      const pos = g.position;
      const point = scene.project(pos?.x ?? e.x, pos?.z ?? e.y, (pos?.y ?? e.z ?? 0) + worldHeight);
      if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) continue;
      if (point.x < -60 || point.x > width + 60 || point.y < -40 || point.y > height + 40) continue;

      desired.add(id);
      let bar = bars.get(id);
      if (!bar) {
        bar = makeBar(id);
        bars.set(id, bar);
      }

      const ratio = Math.max(0, Math.min(1, e.hp / Math.max(1, e.maxHp)));
      if (bar.ratio == null) {
        bar.ratio = ratio;
        bar.trail = ratio;
      } else {
        if (ratio < bar.ratio - 1e-4) {
          bar.trail = Math.max(bar.trail ?? bar.ratio, bar.ratio);
          bar.holdUntil = nowMs + 140;
        } else if (ratio > (bar.trail ?? ratio)) {
          bar.trail = ratio;
        }
        bar.ratio = ratio;
      }

      if (!paused && nowMs >= bar.holdUntil && bar.trail > bar.ratio) {
        const step = 1 - Math.exp(-dt * 7.5);
        bar.trail += (bar.ratio - bar.trail) * step;
        if (bar.trail - bar.ratio < 0.003) bar.trail = bar.ratio;
      }

      const isAlly = e.kind === 'companion' || e.kind === 'decoy' || g.userData?.isCompanion;
      const role = isAlly ? 'ally' : 'enemy';
      const rank = isAlly ? 'normal' : rankOf(e);
      const tickTier = e.maxHp >= 140 ? 'dense' : 'base';
      if (bar.role !== role) {
        bar.role = role;
        bar.root.dataset.role = role;
      }
      if (bar.rank !== rank) {
        bar.rank = rank;
        bar.root.dataset.rank = rank;
      }
      if (bar.ticksClass !== tickTier) {
        bar.ticksClass = tickTier;
        bar.root.dataset.ticks = tickTier;
      }
      const cache = bar.cache ??= {};
      const stasis = Boolean(e.stasis);
      if (cache.belowBadge !== badgeBelow) {
        cache.belowBadge = badgeBelow;
        bar.root.classList?.toggle?.('below-badge', badgeBelow);
      }
      if (cache.stasis !== stasis) {
        cache.stasis = stasis;
        bar.root.classList?.toggle?.('is-stasis', stasis);
      }

      const leftPx = `${Math.round(point.x)}px`;
      const topPx = `${Math.round(point.y) + (badgeBelow ? 3 : 0)}px`;
      const opacity = entry.ghostOpacity == null ? '' : String(entry.ghostOpacity);
      const fillWidth = `${(bar.ratio * 100).toFixed(2)}%`;
      const lagWidth = `${(Math.max(bar.ratio, bar.trail ?? bar.ratio) * 100).toFixed(2)}%`;
      if (cache.left !== leftPx) {
        cache.left = leftPx;
        bar.root.style.left = leftPx;
      }
      if (cache.top !== topPx) {
        cache.top = topPx;
        bar.root.style.top = topPx;
      }
      if (cache.opacity !== opacity) {
        cache.opacity = opacity;
        bar.root.style.opacity = opacity;
      }
      if (cache.fillWidth !== fillWidth) {
        cache.fillWidth = fillWidth;
        bar.fill.style.width = fillWidth;
      }
      if (cache.lagWidth !== lagWidth) {
        cache.lagWidth = lagWidth;
        bar.lag.style.width = lagWidth;
      }

      const shieldTotal = Math.max(0, (e.shield || 0) + (e.wardShield || 0));
      const shieldVisible = shieldTotal > 0.5;
      const shieldHidden = !shieldVisible;
      if (cache.shieldHidden !== shieldHidden) {
        cache.shieldHidden = shieldHidden;
        bar.shield.hidden = shieldHidden;
      }
      if (shieldVisible) {
        const shieldRatio = Math.max(0.06, Math.min(1, shieldTotal / Math.max(1, e.maxHp)));
        const shieldWidth = `${(shieldRatio * 100).toFixed(2)}%`;
        const shieldKind = e.wardShield > 0 && !(e.shield > 0) ? 'ward' : 'shield';
        if (cache.shieldWidth !== shieldWidth) {
          cache.shieldWidth = shieldWidth;
          bar.shield.style.width = shieldWidth;
        }
        if (cache.shieldKind !== shieldKind) {
          cache.shieldKind = shieldKind;
          bar.shield.dataset.shieldKind = shieldKind;
        }
      }

      const hasNative = !isAlly && Boolean(e.nativePrimitive?.label || e.nativePrimitive);
      const sampledCount = !isAlly && Array.isArray(e.sampledSpells) ? e.sampledSpells.length : 0;
      const hasSampled = sampledCount > 0;
      const casterVisible = hasNative || hasSampled;
      const simTime = snapshot.time ?? 0;
      const isCasting = casterVisible && (e.windup ?? 0) > simTime;
      const metaHidden = !casterVisible;
      if (cache.metaHidden !== metaHidden) {
        cache.metaHidden = metaHidden;
        bar.meta.hidden = metaHidden;
        bar.root.dataset.caster = casterVisible ? '1' : '0';
      }
      if (cache.isCasting !== isCasting) {
        cache.isCasting = isCasting;
        bar.root.classList?.toggle?.('is-casting', isCasting);
      }
      if (casterVisible) {
        const nativeHidden = !hasNative;
        const sampledHidden = !hasSampled;
        if (cache.nativeHidden !== nativeHidden) {
          cache.nativeHidden = nativeHidden;
          bar.nativeBar.hidden = nativeHidden;
        }
        if (cache.sampledHidden !== sampledHidden) {
          cache.sampledHidden = sampledHidden;
          bar.sampledBar.hidden = sampledHidden;
        }
        if (hasNative) {
          const nativeEl = String(e.nativePrimitive?.element || '');
          if (cache.nativeEl !== nativeEl) {
            cache.nativeEl = nativeEl;
            bar.nativeBar.dataset.element = nativeEl;
          }
        }
        if (hasSampled) {
          const sampledKey = `${sampledCount}:${e.sampledSpells[0]?.element || ''}`;
          if (cache.sampledKey !== sampledKey) {
            cache.sampledKey = sampledKey;
            bar.sampledBar.dataset.count = String(Math.min(9, sampledCount));
            bar.sampledBar.dataset.element = String(e.sampledSpells[0]?.element || '');
          }
        }
      }
    }

    for (const id of [...bars.keys()]) {
      if (!desired.has(id)) removeBar(id);
    }
  }

  return {
    sync,
    clear,
    dispose() {
      clear();
      host?.remove();
    },
  };
}
