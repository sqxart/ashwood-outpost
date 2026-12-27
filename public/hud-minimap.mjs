const size = 184;
const scale = 3.8;
const step = 3;
const biomes = {
  ashwood: { name: '灰林疏影', color: '#88a07a' },
  autumn: { name: '秋枫林带', color: '#c99c6d' },
  mycelia: { name: '荧光菌沼', color: '#5da59f' },
  amethyst: { name: '紫晶矿脉', color: '#9678b6' },
};

export function sampleMinimapBiomeColor(info) {
  const biome = Object.hasOwn(biomes, info?.biome) ? biomes[info.biome] : biomes.ashwood;
  return { name: biome.name, color: info?.path || info?.type === 'path' ? '#deddcc' : biome.color };
}

/** 在小地图上绘制未触发伏击诱饵的轻微脉冲点，提示存在可疑目标而不暴露敌军阵型。 */
export function drawAmbushDecoyPulse(ctx, x, y, time = 0) {
  if (!ctx || !Number.isFinite(x) || !Number.isFinite(y)) return;
  const pulse = 0.5 + 0.5 * Math.sin((Number(time) || 0) * 4.2);
  ctx.save?.();
  ctx.beginPath();
  ctx.arc(x, y, 2.8 + pulse * 3.2, 0, Math.PI * 2);
  ctx.strokeStyle = `rgba(224, 158, 56, ${(0.52 - pulse * 0.34).toFixed(2)})`;
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(x, y, 2.1, 0, Math.PI * 2);
  ctx.fillStyle = `rgba(232, 168, 66, ${(0.64 + pulse * 0.24).toFixed(2)})`;
  ctx.fill();
  ctx.restore?.();
}

export function createMinimapOverlay({ terrainAtFn, seedNumberFn, doc = globalThis.document } = {}) {
  const map = doc?.getElementById('minimap'), panel = map?.parentElement;
  let stage, canvas, ctx, previous;
  if (panel) {
    stage = doc.createElement('div');
    stage.className = 'minimap-stage';
    canvas = doc.createElement('canvas');
    canvas.id = 'minimapTerrain';
    canvas.className = 'minimap-terrain-overlay';
    canvas.width = canvas.height = size;
    canvas.hidden = true;
    canvas.setAttribute('aria-hidden', 'true');
    panel.insertBefore(stage, map);
    stage.append(map, canvas);
    ctx = canvas.getContext('2d');
  }

  // 环形采样格比可见宽度多一格，可同时保存两侧只露出部分的单元。
  const stride = Math.ceil(size / step) + 1;
  const cells = new Array(stride * stride);
  const wrap = value => ((value % stride) + stride) % stride;

  function renderTerrain({ world, space, mission, location } = {}) {
    const shown = Boolean(ctx && terrainAtFn && world && location !== 'camp' &&
      world.version === 'greywood-layers-4' && Math.round((world.z ?? 0) / 4) === 0 &&
      !space?.arenaBounds && world.kind !== 'trial' && !/^T[1-5]$/.test(mission?.id ?? ''));
    if (canvas) canvas.hidden = !shown;
    if (!shown) return false;

    const { x, y, seed, version, kind, worldModifiers } = world;
    const modifiers = JSON.stringify(worldModifiers);
    const sameMap = previous && previous.seed === seed && previous.version === version &&
      previous.kind === kind && previous.modifiers === modifiers && previous.id === world.id;
    if (!sameMap) {
      cells.fill(undefined);
      previous = { seed, version, kind, modifiers, id: world.id, x, y, px: 0, py: 0 };
    }
    const px = Math.round((x - previous.x) * scale), py = Math.round((y - previous.y) * scale);
    const dx = px - previous.px, dy = py - previous.py;
    if (sameMap && dx === 0 && dy === 0) return true;
    previous.px = px;
    previous.py = py;
    const seedValue = seedNumberFn?.(seed) ?? seed;
    const options = { version, worldKind: kind, worldModifiers };
    const ox = previous.x - size / (2 * scale), oy = previous.y - size / (2 * scale);

    function cellColor(col, row) {
      const index = wrap(row) * stride + wrap(col);
      const cached = cells[index];
      if (cached?.col === col && cached.row === row) return cached.color;
      const info = terrainAtFn(seedValue, ox + col * step / scale, oy + row * step / scale, options);
      const color = sampleMinimapBiomeColor(info).color;
      cells[index] = { col, row, color };
      return color;
    }
    // 只补绘两个不重叠的露边矩形，并将同行的同色格合成一次填充。
    function paint(left, top, right, bottom) {
      for (let y0 = top; y0 < bottom;) {
        const row = Math.floor((py + y0) / step);
        const y1 = Math.min(bottom, (row + 1) * step - py);
        let start = left, color;
        for (let x0 = left; x0 < right;) {
          const col = Math.floor((px + x0) / step);
          const next = cellColor(col, row);
          if (color !== next) {
            if (x0 > start) {
              ctx.fillStyle = color;
              ctx.fillRect(start, y0, x0 - start, y1 - y0);
            }
            start = x0;
            color = next;
          }
          x0 = Math.min(right, (col + 1) * step - px);
        }
        if (right > start) {
          ctx.fillStyle = color;
          ctx.fillRect(start, y0, right - start, y1 - y0);
        }
        y0 = y1;
      }
    }
    if (!sameMap || Math.abs(dx) >= size || Math.abs(dy) >= size || !ctx.drawImage) {
      paint(0, 0, size, size);
    } else {
      ctx.drawImage(canvas, -dx, -dy);
      if (dx > 0) paint(size - dx, 0, size, size);
      if (dx < 0) paint(0, 0, -dx, size);
      const left = Math.max(0, -dx), right = Math.min(size, size - dx);
      if (dy > 0) paint(left, size - dy, right, size);
      if (dy < 0) paint(left, 0, right, -dy);
    }
    return true;
  }

  function dispose() {
    if (stage?.parentElement) {
      stage.parentElement.insertBefore(map, stage);
      stage.remove();
    }
  }

  return { renderTerrain, dispose };
}
