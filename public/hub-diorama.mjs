import * as THREE from './vendor/three/three.module.js';

export const companionVariants = {
  companion: { name: '灰林巡修员', maxHp: 90, moveSpeed: 4.8, desc: '前往信标附近警戒协防。敌人贴近时会后撤。' },
  golem: { name: '重装铁卫魔像', maxHp: 155, moveSpeed: 3.6, desc: '上前吸引敌人，受到的伤害减少 28%。' },
  raven: { name: '奥术星盘鸦', maxHp: 72, moveSpeed: 5.8, desc: '从远处发射星尘弹，共鸣芯片冷却缩短 20%。' },
};
const weaponLabels = { balanced: '制式长剑', greatsword: '灰林重剑', rapier: '流光细剑' };

export function createPreviewCard({ doc, scene, parent, id, title, before, buildScene }) {
  if (!parent) return { sync() {}, dispose() {} };
  const card = doc.createElement('section'), heading = doc.createElement('h3');
  const viewport = doc.createElement('div'), fallback = doc.createElement('div');
  card.id = id === 'hub-diorama' ? 'hubDioramaCard' : 'workshopPreviewCard';
  viewport.id = id === 'hub-diorama' ? 'hubDioramaViewport' : 'workshopPreviewViewport';
  card.className = 'v4-panel v4-preview';
  heading.className = 'v4-eyebrow';
  heading.textContent = title;
  viewport.className = 'v4-viewport';
  fallback.className = 'v4-viewport-fallback';
  viewport.append(fallback);
  card.append(heading, viewport);
  parent.insertBefore(card, before ?? null);

  const reducedMotion = doc.defaultView?.matchMedia?.('(prefers-reduced-motion: reduce)');
  let display, summary, claimed = false, cachedW = 0, cachedH = 0, lastVisible = null;
  const ResizeObs = doc.defaultView?.ResizeObserver ?? globalThis.ResizeObserver;
  const ro = typeof ResizeObs === 'function' ? new ResizeObs(entries => {
    const cr = entries?.[0]?.contentRect;
    if (cr) { cachedW = cr.width; cachedH = cr.height; }
  }) : null;
  ro?.observe?.(viewport);
  function render(now, _pointer, renderer) {
    if (!renderer || !claimed) return;
    if (!(cachedW > 0 && cachedH > 0)) return;
    const aspect = cachedW / cachedH;
    if (display.camera.aspect !== aspect) {
      display.camera.aspect = aspect;
      display.camera.updateProjectionMatrix();
    }
    display.animate(reducedMotion?.matches ? 0 : now * .001);
    renderer.clear();
    renderer.render(display.scene, display.camera);
  }

  function release() {
    if (!claimed) return;
    claimed = false;
    if (scene.activeView === id || scene.activeView == null) scene.restoreWorldHost?.();
  }

  function sync(active, readout, selection) {
    if (summary !== readout) {
      summary = readout;
      fallback.textContent = readout;
      viewport.setAttribute('aria-label', readout);
    }
    const canRender = Boolean(active && !scene?.softwareRenderer && !scene?.contextLost && scene?.setViewHost
      && !viewport.closest?.('[hidden]') && (viewport.checkVisibility?.({ visibilityProperty: true }) ?? true));
    if (canRender && (!ro || !(cachedW > 0 && cachedH > 0))) {
      const rect = viewport.getBoundingClientRect?.();
      if (rect) { cachedW = rect.width; cachedH = rect.height; }
    }
    const visible = Boolean(canRender && cachedW > 0 && cachedH > 0);
    if (lastVisible !== visible) {
      lastVisible = visible;
      fallback.hidden = visible;
      viewport.classList.toggle('is-rendered', visible);
    }
    if (!visible) {
      release();
      return;
    }
    if (!display) {
      display = buildScene();
      scene.registerSubView(id, render);
    }
    display.select(selection);
    if (!claimed || (scene.activeView != null && scene.activeView !== id)) {
      claimed = true;
      scene.setViewHost(viewport, id);
    }
  }

  function dispose() {
    ro?.disconnect?.();
    release();
    if (display) {
      scene.registerSubView(id, null);
      display.scene.traverse(node => {
        node.geometry?.dispose();
        const materials = Array.isArray(node.material) ? node.material : node.material ? [node.material] : [];
        for (const mat of materials) {
          mat?.map?.dispose();
          mat?.dispose();
        }
      });
      display = null;
    }
    card.remove();
  }

  return { sync, dispose };
}

function buildDioramaScene() {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color('#f4f4f2');
  const camera = new THREE.PerspectiveCamera(37, 1, .1, 30);
  camera.position.set(4.5, 3.2, 6);
  camera.lookAt(0, .65, 0);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x777775, 2.4));
  const mesh = (geometry, color) => new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ color }));
  const platform = mesh(new THREE.CylinderGeometry(1.65, 1.85, .38, 8), 0xa6a69f);
  const outpost = mesh(new THREE.BoxGeometry(1.15, .7, .85), 0x5a5a56);
  outpost.position.set(-.55, .54, -.2);
  const halo = new THREE.Group();
  const ring = mesh(new THREE.TorusGeometry(1.38, .026, 8, 48, Math.PI * 1.72), 0xfffa00);
  ring.rotation.x = Math.PI / 2;
  ring.position.y = .23;
  halo.add(ring);
  const hero = new THREE.Group();
  hero.position.set(.6, .2, .26);
  const body = mesh(new THREE.CapsuleGeometry(.14, .34, 3, 8), 0x161616);
  body.position.y = .33;
  const sword = mesh(new THREE.BoxGeometry(1, 1, .06), 0xfffa00);
  sword.position.set(.3, .51, .08);
  sword.rotation.z = -.4;
  hero.add(body, sword);
  scene.add(platform, outpost, halo, hero);
  return {
    scene, camera,
    select(weapon) {
      if (weapon === 'greatsword') sword.scale.set(.23, .94, 1);
      else if (weapon === 'rapier') sword.scale.set(.055, .83, 1);
      else sword.scale.set(.12, .72, 1);
    },
    animate(seconds) { halo.rotation.y = seconds * .65; hero.rotation.y = seconds * .35; },
  };
}

export function createHubDiorama({ scene, doc = globalThis.document } = {}) {
  const parent = doc?.querySelector('#campPanel .camp-sidebar');
  const card = createPreviewCard({
    doc, scene, parent, id: 'hub-diorama', title: '// OUTPOST MONITOR · 前哨实时监测', buildScene: buildDioramaScene,
  });
  function sync(snapshot = {}, active = snapshot.location === 'camp' && doc?.getElementById('hubWorkshop')?.hidden !== false) {
    const profile = snapshot.profile ?? {};
    const weapon = profile.weapon ?? 'balanced';
    const companion = profile.companionVariants?.[profile.companionKind] ??
      companionVariants[profile.companionKind] ?? companionVariants.companion;
    const weaponName = profile.weapons?.[weapon]?.label ?? weaponLabels[weapon] ?? weaponLabels.balanced;
    card.sync(active, `Tier ${profile.tier ?? 0} · ${weaponName} · ${companion.name}`, weapon);
  }
  return { sync, dispose: card.dispose };
}
