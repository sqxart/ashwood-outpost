/**
 * 前端 Canvas 法术技能卡生成器与 B 站 Toy 相册/分享桥接。
 * 严格遵循零站外链接原则：卡片内绝不渲染任何 URL、域名或外部二维码。
 */

export const ELEMENT_THEMES = Object.freeze({
  fire: { label: '炽焰', color: '#c2410c', tint: '#fff1eb', accent: '#ffb703' },
  wind: { label: '狂岚', color: '#0e7490', tint: '#ecf9fb', accent: '#7ce0d3' },
  lightning: { label: '狂雷', color: '#926200', tint: '#fffbe6', accent: '#fffa00' },
  ice: { label: '玄冰', color: '#2b7de9', tint: '#edf5ff', accent: '#8ecae6' },
  plant: { label: '植物', color: '#2f855a', tint: '#eefaf2', accent: '#81c784' },
  space: { label: '空间', color: '#6b21a8', tint: '#f6effd', accent: '#00d4ff' },
  shadow: { label: '暗影', color: '#3b3248', tint: '#f1eef5', accent: '#a855f7' },
});

function wrapText(ctx, text, maxWidth, maxLines = 3) {
  const chars = [...String(text || '').replace(/\s+/g, ' ').trim()];
  const lines = [];
  let line = '';
  for (const ch of chars) {
    const next = line + ch;
    if (ctx.measureText(next).width > maxWidth && line) {
      lines.push(line);
      line = ch;
      if (lines.length >= maxLines) break;
    } else {
      line = next;
    }
  }
  if (line && lines.length < maxLines) lines.push(line);
  if (lines.length === maxLines && chars.length > lines.join('').length) {
    lines[maxLines - 1] = lines[maxLines - 1].slice(0, -1) + '…';
  }
  return lines;
}

function drawSigilEmblem(ctx, cx, cy, r, theme, tier) {
  ctx.save();
  ctx.translate(cx, cy);
  ctx.strokeStyle = theme.color;
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.arc(0, 0, r, 0, Math.PI * 2);
  ctx.stroke();

  ctx.lineWidth = 1.6;
  ctx.globalAlpha = 0.6;
  ctx.beginPath();
  ctx.arc(0, 0, r * 0.78, 0, Math.PI * 2);
  ctx.stroke();
  ctx.globalAlpha = 1;

  const sides = Math.max(3, Math.min(8, tier + 2));
  ctx.beginPath();
  for (let i = 0; i <= sides; i++) {
    const a = -Math.PI / 2 + (i * Math.PI * 2) / sides;
    const x = Math.cos(a) * r * 0.78;
    const y = Math.sin(a) * r * 0.78;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.stroke();

  ctx.fillStyle = theme.accent;
  ctx.beginPath();
  for (let i = 0; i <= 8; i++) {
    const a = -Math.PI / 2 + (i * Math.PI) / 4;
    const rad = i % 2 === 0 ? r * 0.44 : r * 0.22;
    const x = Math.cos(a) * rad;
    const y = Math.sin(a) * rad;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.closePath();
  ctx.fill();
  ctx.strokeStyle = '#161616';
  ctx.lineWidth = 2;
  ctx.stroke();
  ctx.restore();
}

export function getToyCardCapabilities(toy = globalThis.window?.toy) {
  const supports = name => typeof toy?.[name] === 'function' &&
    (typeof toy?.isSupport !== 'function' || Boolean(toy.isSupport(name)));
  return {
    canSaveAlbum: supports('saveImageToAlbum'),
    canSharePicture: supports('sharePicture'),
  };
}

/** 异步检测当前容器是否真实支持保存/分享图片（兼容真 SDK 返回 Promise 的 isSupport）。 */
export async function resolveToyCardCapabilities(toy = globalThis.window?.toy) {
  const check = async name => {
    if (typeof toy?.[name] !== 'function') return false;
    if (typeof toy?.isSupport !== 'function') return true;
    try { return Boolean(await toy.isSupport(name)); } catch { return false; }
  };
  const [canSaveAlbum, canSharePicture] = await Promise.all([
    check('saveImageToAlbum'),
    check('sharePicture'),
  ]);
  return { canSaveAlbum, canSharePicture };
}

/** 导出 <= 2MB 的图片 dataURL；PNG 超限时自动转高质量 JPEG 保障客户端相册/分享成功。 */
function exportCardDataUrl(canvas, maxBytes = 2 * 1024 * 1024) {
  const png = canvas.toDataURL('image/png');
  if (png.length <= maxBytes) return png;
  const jpg = canvas.toDataURL('image/jpeg', 0.9);
  return jpg.length <= maxBytes ? jpg : canvas.toDataURL('image/jpeg', 0.78);
}

/** 推断法术主元素（旧存档/缺省顶层 element 时回退融合项、源码声明或名称关键词）。 */
export function resolveSpellElement(spell) {
  const direct = String(spell?.element || '').trim().toLowerCase();
  if (Object.hasOwn(ELEMENT_THEMES, direct)) return direct;
  const fusion = Array.isArray(spell?.fusionElements) ? spell.fusionElements : [];
  for (const item of fusion) {
    const k = String(item || '').trim().toLowerCase();
    if (Object.hasOwn(ELEMENT_THEMES, k)) return k;
  }
  const source = String(spell?.source || spell?.code || '');
  const srcMatch = source.match(/element\s*:\s*['"]([a-z]+)['"]/i);
  if (srcMatch && Object.hasOwn(ELEMENT_THEMES, srcMatch[1].toLowerCase())) {
    return srcMatch[1].toLowerCase();
  }
  const text = `${spell?.name || ''} ${spell?.description || ''}`;
  const kw = [
    ['plant', /植物|草木|藤|荆棘|孢|毒|图腾/],
    ['space', /空间|折跃|瞬移|闪现|星隙|黑洞|传送/],
    ['shadow', /暗影|幽影|冥|虚空|腐蚀|咒/],
    ['ice', /冰|霜|雪|寒|冻/],
    ['lightning', /雷|电|弧|霆|闪/],
    ['wind', /风|岚|旋|飓|叶轮/],
    ['fire', /火|焰|炎|炽|焚|灼|爆/],
  ];
  for (const [key, re] of kw) {
    if (re.test(text)) return key;
  }
  return 'fire';
}

/** 渲染 720×960 高可读性灰林前哨工业风技能卡（无任何外链/域名）。 */
export function renderSpellCardCanvas(canvas, spell, { shareCode = '', anonymous = false, creatorLabel = '' } = {}) {
  if (!canvas || typeof canvas.getContext !== 'function') return null;
  const W = 720, H = 960;
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  const theme = ELEMENT_THEMES[resolveSpellElement(spell)] || ELEMENT_THEMES.fire;
  const tier = Math.max(1, Math.min(5, Number(spell?.tier) || 2));
  const fusion = Array.isArray(spell?.fusionElements) ? spell.fusionElements : [];
  const label = anonymous ? '匿名构筑师' : (creatorLabel || spell?.creator?.label || '前哨构筑师');
  const codeFingerprint = shareCode ? `${shareCode.slice(0, 14)}…${shareCode.slice(-8)}` : '点击下方复制完整法术口令';

  // 外框与纸白底板
  ctx.fillStyle = '#121417';
  ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = '#f4f4f2';
  ctx.fillRect(22, 22, W - 44, H - 44);

  // 顶部元素色带与阶位铭牌（按实测文本宽度绘制黑底框，防末字溢框）
  ctx.fillStyle = theme.color;
  ctx.fillRect(22, 22, W - 44, 16);
  const badgeText = `T${tier} · ${theme.label}`;
  ctx.font = 'bold 24px "Microsoft YaHei", sans-serif';
  ctx.textBaseline = 'middle';
  const badgeW = Math.max(138, Math.ceil(ctx.measureText(badgeText).width) + 28);
  ctx.fillStyle = '#161616';
  ctx.fillRect(48, 56, badgeW, 42);
  ctx.fillStyle = '#fffa00';
  ctx.fillText(badgeText, 62, 77);

  ctx.fillStyle = '#5c5c5c';
  ctx.font = 'bold 18px "Microsoft YaHei", sans-serif';
  ctx.textAlign = 'right';
  ctx.fillText('灰林前哨 · 站内打开即玩', W - 48, 77);
  ctx.textAlign = 'left';

  // 中部图腾展区
  ctx.fillStyle = theme.tint;
  ctx.fillRect(48, 118, W - 96, 250);
  ctx.strokeStyle = '#161616';
  ctx.lineWidth = 2;
  ctx.strokeRect(48, 118, W - 96, 250);
  drawSigilEmblem(ctx, W / 2, 243, 86, theme, tier);

  // 法术名与双系角标
  ctx.fillStyle = '#161616';
  ctx.font = 'bold 44px "Microsoft YaHei", sans-serif';
  ctx.fillText(String(spell?.name || '未命名术式').slice(0, 14), 48, 426);
  const rawVer = Number(spell?.lineage?.version ?? spell?.version ?? 1);
  const lnVer = Number.isInteger(rawVer) && rawVer > 1 ? rawVer : 1;
  const lnHistory = Array.isArray(spell?.lineage?.tweakHistory)
    ? spell.lineage.tweakHistory.map(x => String(x || '').trim()).filter(Boolean).slice(-3)
    : [];
  const lnSuffix = (lnVer > 1 || lnHistory.length)
    ? ` · v${lnVer}${lnHistory.length ? ` (${lnHistory.join(' → ')})` : ''}`
    : '';
  const baseMeta = fusion.length === 2
    ? `双系 · ${ELEMENT_THEMES[fusion[0]]?.label || fusion[0]} × ${ELEMENT_THEMES[fusion[1]]?.label || fusion[1]}`
    : `源系 · ${theme.label} · 立体术式`;
  const maxMetaW = W - 96;
  ctx.fillStyle = theme.color;
  ctx.font = 'bold 20px "Microsoft YaHei", sans-serif';
  let metaText = baseMeta + lnSuffix;
  if (ctx.measureText(metaText).width > maxMetaW) {
    metaText = wrapText(ctx, metaText, maxMetaW, 1)[0] || baseMeta;
  }
  ctx.fillText(metaText, 48, 470);

  // 描述正文
  ctx.fillStyle = '#2d2d2d';
  ctx.font = '24px "Microsoft YaHei", sans-serif';
  const descLines = wrapText(ctx, spell?.description || spell?.summary || '', W - 96, 3);
  descLines.forEach((line, idx) => ctx.fillText(line, 48, 526 + idx * 36));

  // 四维数值条
  const stats = [
    ['魔力消耗', `${spell?.manaCost ?? 0}`],
    ['冷却时间', `${spell?.cooldown ?? 0}s`],
    ['持续时间', `${spell?.duration ?? 0}s`],
    ['法术阶位', `T${tier}`],
  ];
  const cellW = (W - 96 - 24) / 4;
  stats.forEach(([k, v], i) => {
    const x = 48 + i * (cellW + 8);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(x, 650, cellW, 88);
    ctx.strokeStyle = '#161616';
    ctx.lineWidth = 2;
    ctx.strokeRect(x, 650, cellW, 88);
    ctx.fillStyle = '#5c5c5c';
    ctx.font = '16px "Microsoft YaHei", sans-serif';
    ctx.fillText(k, x + 14, 678);
    ctx.fillStyle = '#161616';
    ctx.font = 'bold 28px "Microsoft YaHei", sans-serif';
    ctx.fillText(v, x + 14, 712);
  });

  // 标签条
  const tags = Array.isArray(spell?.tags) ? spell.tags.slice(0, 5) : [];
  let tx = 48;
  ctx.font = 'bold 18px "Microsoft YaHei", sans-serif';
  for (const tag of tags) {
    const tw = Math.min(180, ctx.measureText(tag).width + 28);
    if (tx + tw > W - 48) break;
    ctx.fillStyle = '#e4e4e0';
    ctx.fillRect(tx, 764, tw, 36);
    ctx.strokeStyle = '#161616';
    ctx.lineWidth = 1.5;
    ctx.strokeRect(tx, 764, tw, 36);
    ctx.fillStyle = '#161616';
    ctx.fillText(tag, tx + 14, 782);
    tx += tw + 10;
  }

  // 底部作品水印与口令指纹（零外链，简化面向玩家的提示文案）
  ctx.fillStyle = '#161616';
  ctx.fillRect(48, 824, W - 96, 92);
  ctx.fillStyle = '#fffa00';
  ctx.font = 'bold 20px "Microsoft YaHei", sans-serif';
  ctx.fillText(`口令校验：${codeFingerprint}`, 68, 856);
  ctx.fillStyle = '#f4f4f2';
  ctx.font = '17px "Microsoft YaHei", sans-serif';
  ctx.fillText(`作者：${label}　·　打开《灰林前哨》工坊粘贴口令即可导入试玩`, 68, 892);

  return canvas;
}

export async function shareOrSaveSpellCard({
  canvas,
  spell,
  mode = 'auto',
  toy = globalThis.window?.toy,
  doc = globalThis.document,
} = {}) {
  if (!canvas || typeof canvas.toDataURL !== 'function') {
    throw new Error('当前环境不支持生成技能卡图片');
  }
  const dataUrl = exportCardDataUrl(canvas);
  const caps = await resolveToyCardCapabilities(toy);
  if (mode === 'share' && caps.canSharePicture) {
    await toy.sharePicture({ base64Data: dataUrl });
    return { action: 'sharePicture', ok: true };
  }
  if ((mode === 'save' || mode === 'auto') && caps.canSaveAlbum) {
    await toy.saveImageToAlbum({ base64Data: dataUrl });
    return { action: 'saveImageToAlbum', ok: true };
  }
  if (mode === 'auto' && caps.canSharePicture) {
    await toy.sharePicture({ base64Data: dataUrl });
    return { action: 'sharePicture', ok: true };
  }
  if (doc?.createElement) {
    const link = doc.createElement('a');
    link.href = dataUrl;
    const safeName = String(spell?.name || 'spell').replace(/[\\/:*?"<>|\s]+/g, '-').slice(0, 32);
    link.download = `ashwood-${safeName}.png`;
    doc.body?.append?.(link);
    link.click?.();
    link.remove?.();
  }
  return { action: 'download', ok: true };
}
