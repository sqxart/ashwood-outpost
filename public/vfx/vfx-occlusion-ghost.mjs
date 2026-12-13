const contains = (rect, x, y) => x >= rect[0] && y >= rect[1] && x <= rect[2] && y <= rect[3];

function hasCover(structures, enemy, cut, hideBasement) {
  const { x, y, z = 0 } = enemy;
  for (const structure of structures) {
    for (const surface of structure.surfaces ?? []) {
      if (surface.zEnd !== undefined || surface.z <= z + 0.8 || surface.z > cut ||
          (hideBasement && surface.z < -2)) continue;
      if (contains(surface.rect, x, y) && !surface.holes?.some(h => contains(h, x, y))) return true;
    }
  }
  return false;
}

function tierOf(e) {
  if (e.boss || e.kind === 'defector') return 'boss';
  return e.elite || e.kind === 'elite' || (e.baseMaxHp ?? e.maxHp) >= 100 ? 'elite' : 'normal';
}

/** A depth-tested second draw of the visible body. Only the three tint materials are owned. */
export class EnemyOcclusionGhostPool {
  constructor({ THREE, scene, maxGhosts = 12 }) {
    this.THREE = THREE;
    this.scene = scene;
    this.maxGhosts = maxGhosts;
    const tint = (color, opacity) => new THREE.MeshBasicMaterial({ color, opacity, transparent: true,
      depthFunc: THREE.GreaterDepth, depthTest: true, depthWrite: false, toneMapped: false });
    this.materials = { normal: tint(0xff4c58, 0.42), elite: tint(0xffb338, 0.48), boss: tint(0xc96eff, 0.54) };
    this.ghosts = new Map();
    this.candidates = [];
    this.sources = [];
    this.inverseScene = new THREE.Matrix4();
    this.active = true;
    this.avgFrameMs = 0;
    this.recoveryMs = 0;
    this.state = null;
  }

  get activeCount() { return this.ghosts.size; }

  _makeProxy(source, material) {
    const proxy = source.isSkinnedMesh && source.skeleton
      ? new this.THREE.SkinnedMesh(source.geometry, material) : new this.THREE.Mesh(source.geometry, material);
    if (proxy.isSkinnedMesh) {
      proxy.bindMode = source.bindMode;
      proxy.bind(source.skeleton, source.bindMatrix);
    }
    proxy.userData.borrowedGeometry = proxy.userData.borrowedSkeleton = true;
    proxy.frustumCulled = proxy.castShadow = proxy.receiveShadow = false;
    proxy.renderOrder = 12;
    proxy.matrixAutoUpdate = false;
    // LayerScene animates enemy limbs after the VFX tick. Use the rendered pose for this draw.
    proxy.onBeforeRender = () => {
      proxy.matrixWorld.copy(source.matrixWorld);
      if (proxy.isSkinnedMesh) proxy.bindMatrixInverse.copy(source.bindMatrixInverse);
    };
    return proxy;
  }

  sync(host, state) {
    this.state = state;
    if (!this.active) return;
    const structures = (state?.space ?? host?.space)?.structures;
    const hero = state?.world;
    const cut = (host?.clipValue ?? 10.5) - 0.2;
    const hideBasement = host?.info?.level >= 0 && host.info.stair?.from !== -4;
    const candidates = this.candidates;
    candidates.length = 0;
    if (structures?.length && !host.info?.underground && hero && host.dynamic) {
      for (const entry of host.dynamic.values()) {
        const { e, g } = entry;
        if (!g?.visible || !g.userData.isEnemy || !g.userData.bodyRoot?.visible || e.hp === 0) continue;
        if (!hasCover(structures, e, cut, hideBasement)) continue;
        candidates.push(entry);
      }
      const distance = ({ e }) => (e.x - hero.x) ** 2 + (e.y - hero.y) ** 2;
      candidates.sort((a, b) => distance(a) - distance(b));
    }

    for (const ghost of this.ghosts.values()) ghost.seen = false;
    if (candidates.length) {
      this.scene.updateWorldMatrix(true, false);
      this.inverseScene.copy(this.scene.matrixWorld).invert();
    }
    let count = 0;
    for (const { e, g } of candidates) {
      if (count === this.maxGhosts) break;
      const body = g.userData.bodyRoot, sources = this.sources;
      let faded = false;
      body.traverse(o => { if (o.isMesh && o.userData.ghostFaded) faded = true; });
      if (faded) continue;
      sources.length = 0;
      body.traverseVisible(o => {
        if (o.isMesh && o.name !== 'actorContact' && o.name !== 'footRing' && o.name !== '生命条' &&
            !o.name.includes('环')) sources.push(o);
      });
      if (!sources.length) continue;
      let ghost = this.ghosts.get(e.id);
      if (!ghost) {
        const group = new this.THREE.Group();
        group.name = 'vfxEnemyOcclusionGhost';
        group.renderOrder = 12;
        this.scene.add(group);
        ghost = { group, sources: [] };
        this.ghosts.set(e.id, ghost);
      }
      const material = this.materials[tierOf(e)];
      if (ghost.slot !== body.userData.modelSlot || ghost.sources.length !== sources.length ||
          sources.some((o, i) => ghost.sources[i] !== o)) {
        ghost.group.clear();
        ghost.slot = body.userData.modelSlot;
        ghost.sources = sources.slice();
        for (const source of sources) ghost.group.add(this._makeProxy(source, material));
      }
      body.updateWorldMatrix(true, true);
      for (let i = 0; i < sources.length; i++) {
        const source = sources[i], proxy = ghost.group.children[i];
        proxy.material = material;
        proxy.morphTargetInfluences = source.morphTargetInfluences;
        proxy.matrix.multiplyMatrices(this.inverseScene, source.matrixWorld);
        proxy.matrixWorldNeedsUpdate = true;
      }
      ghost.seen = true;
      count++;
    }
    for (const [id, ghost] of this.ghosts) {
      if (!ghost.seen) { ghost.group.removeFromParent(); this.ghosts.delete(id); }
    }
    this.sources.length = candidates.length = 0;
  }

  update(host, dt) {
    const frames = host?.frameTimes;
    const ms = frames?.length ? frames[frames.length - 1] : dt * 1000;
    if (ms > 0) this.avgFrameMs += (ms - this.avgFrameMs) * (this.avgFrameMs ? 0.1 : 1);
    if (this.avgFrameMs > 33) {
      this.recoveryMs = 0;
      if (this.active) this._removeAll();
      this.active = false;
    } else if (!this.active) {
      this.recoveryMs = ms > 0 && ms <= 33 ? this.recoveryMs + ms : 0;
      this.active = this.recoveryMs >= 200;
    }
    if (this.state && this.active) this.sync(host, this.state);
  }

  _removeAll() {
    for (const ghost of this.ghosts.values()) ghost.group.removeFromParent();
    this.ghosts.clear();
  }

  clear() {
    this._removeAll();
    this.state = null;
    this.active = true;
    this.avgFrameMs = 0;
    this.recoveryMs = 0;
  }

  dispose() {
    this.clear();
    for (const material of Object.values(this.materials)) material.dispose();
  }
}
