import * as THREE from './vendor/three/three.module.js';
import { createPreviewCard } from './hub-diorama.mjs';

const elements = {
  fire: ['炽焰', 0xff8a36], wind: ['狂岚', 0x79d9cf], lightning: ['狂雷', 0xccb5ff],
  ice: ['玄冰', 0x8edfff], plant: ['植物', 0x8ac85e], space: ['空间', 0x7692ff],
  shadow: ['暗影', 0xab65c9],
};

function buildSpellScene() {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color('#f4f4f2');
  const camera = new THREE.PerspectiveCamera(38, 1, .1, 24);
  camera.position.set(2.9, 2.1, 4.2);
  camera.lookAt(0, 0, 0);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x777775, 2.5));
  const ring = new THREE.Mesh(new THREE.TorusGeometry(1, .025, 8, 48), new THREE.MeshBasicMaterial({ color: 0x161616 }));
  // 预览卡按 Mesh 释放资源，因此每个网格独占几何体和材质。
  const mesh = geometry => new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ flatShading: true }));
  const radial = (count, makeMesh) => Array.from({ length: count }, (_, i) => {
    const angle = i * Math.PI * 2 / count;
    return makeMesh(angle);
  });
  const core = mesh(new THREE.IcosahedronGeometry(.64));
  core.rotation.z = .3;
  const projectile = mesh(new THREE.ConeGeometry(.28, .85, 6));
  projectile.rotation.z = -Math.PI / 2;
  projectile.position.x = .38;
  const trail = [.28, .43, .58].map((distance, i) => {
    const bead = mesh(new THREE.OctahedronGeometry(.17 - i * .04));
    bead.position.x = -distance;
    return bead;
  });
  const beam = mesh(new THREE.CylinderGeometry(.12, .18, 1.75, 6));
  beam.rotation.z = Math.PI / 2;
  const burst = radial(7, angle => {
    const shard = mesh(new THREE.ConeGeometry(.12, .43, 4));
    shard.position.set(.63 * Math.cos(angle), .63 * Math.sin(angle), 0);
    shard.rotation.z = angle - Math.PI / 2;
    return shard;
  });
  const field = [.35, .62, .85].map(radius => {
    const band = mesh(new THREE.TorusGeometry(radius, .035, 6, 32));
    band.rotation.x = Math.PI / 2;
    band.position.y = -.3;
    return band;
  });
  const decoys = [-.47, .47].map(x => {
    const figure = mesh(new THREE.CylinderGeometry(.25, .34, .84, 4));
    const head = mesh(new THREE.OctahedronGeometry(.2));
    figure.position.set(x, -.14, 0);
    head.position.set(x, .53, 0);
    return [figure, head];
  });
  const shield = mesh(new THREE.SphereGeometry(.72, 10, 6, 0, Math.PI));
  shield.rotation.y = Math.PI / 2;
  const shift = mesh(new THREE.OctahedronGeometry(.22));
  shift.position.set(.55, -.36, 0);

  const forms = new Map(Object.entries({
    core: [core], projectile: [projectile, ...trail], beam: [beam, mesh(new THREE.OctahedronGeometry(.28))],
    burst: [mesh(new THREE.IcosahedronGeometry(.32)), ...burst], field,
    decoy: decoys.flat(), 'shield-shift': [shield, shift],
  }).map(([id, meshes]) => {
    const group = new THREE.Group();
    group.add(...meshes);
    group.visible = id === 'core';
    scene.add(group);
    return [id, group];
  }));
  scene.add(ring);
  let selected = forms.get('core');
  return {
    scene, camera,
    select({ element, formId }) {
      selected.visible = false;
      selected = forms.get(formId) ?? forms.get('core');
      selected.visible = true;
      const color = Object.hasOwn(elements, element) ? elements[element][1] : elements.fire[1];
      for (const child of selected.children) child.material.color.setHex(color);
    },
    animate(seconds) {
      selected.rotation.y = seconds * .7;
      ring.rotation.set(.8 + Math.sin(seconds) * .18, seconds * .35, .3);
    },
  };
}

export function createWorkshopPreview({ scene, doc = globalThis.document } = {}) {
  const parent = doc?.querySelector('#hubWorkshop .workshop-col-left');
  const card = createPreviewCard({
    doc, scene, parent, id: 'workshop-preview', title: '// SPELL CALIBRATION PREVIEW · 施法参数预演',
    before: parent?.querySelector('.workshop-status'), buildScene: buildSpellScene,
  });

  function sync(snapshot = {}, active = doc?.getElementById('hubWorkshop')?.hidden === false) {
    if (!active) {
      card.sync(false, '');
      return;
    }
    const compass = doc?.getElementById('spellCompass');
    const groups = compass?.querySelectorAll('.compass-step') ?? [];
    const sourceButton = compass?.querySelector('[data-compass-key="source"][aria-pressed="true"]') ??
      groups[0]?.querySelector('[aria-pressed="true"]');
    const formButton = compass?.querySelector('[data-compass-key="form"][aria-pressed="true"]') ??
      groups[1]?.querySelector('[aria-pressed="true"]');
    const source = sourceButton?.textContent;
    const form = formButton?.textContent;
    const base = doc?.getElementById('researchBase')?.value;
    const library = snapshot.library ?? [];
    const equipped = snapshot.profile?.equipped ?? {};
    const reference = library.find(skill => skill.id === base) ??
      library.find(skill => Object.values(equipped).includes(skill.id));
    const sourceId = sourceButton?.dataset?.compassId ?? Object.keys(elements).find(id => elements[id][0] === source);
    const element = sourceId ?? reference?.element;
    const formId = formButton?.dataset?.compassId ?? 'core';
    const matching = element === reference?.element ? reference : null;
    const manaCost = matching?.manaCost ??
      snapshot.trialManuals?.find(manual => manual.element === element)?.manaCost;
    const budget = Number.isFinite(manaCost) ? manaCost * 2 : '—';
    const sourceLabel = source ?? elements[element]?.[0] ?? '—';
    card.sync(true, `源系 ${sourceLabel}\n形态 ${form ?? '—'}\n预估魔耗功率预算 ${budget}`, { element, formId });
  }
  return { sync, dispose: card.dispose };
}
