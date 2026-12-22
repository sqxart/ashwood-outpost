const storageKey = 'ashwood.onboarding.v1';
const steps = {
  move: '用 [W A S D] 或方向键走几步。',
  sprint: '移动时按住 [Shift]，连续跑一秒。',
  sword: '鼠标指向目标，用 [鼠标左键] 挥剑三次，按住可连砍，近战命中回复魔力并积累把控。',
  dash: '朝想去的方向按一下 [Space] 冲刺。',
  dashStrike: '按 [Space] 冲刺，紧接着按 [鼠标左键] 打出冲刺斩。',
  borrow: '回到入口的试炼石碑旁，等它亮起后按 [F] 借用秘典。',
  borrowedCast: '瞄准导雷桩，按 [V] 施放借用秘典开门。',
  beacon: '下到地下层击败守卫，靠近终端按 [F] 点亮信标。',
  craft: '按 [R] 打开法术工坊，创造一个新魔法或刻录一本前哨制式秘典。',
  equip: '在法术工坊的魔法库里，把魔法装配到 [Q] 槽。',
  cast: '进入任意试炼层或世界，瞄准后按 [Q] 施法一次。',
  overcharge: '按住 [Q] 约 0.55 秒再松开，或攒满三层把控后按 [Q] 打出过载。',
};
const order = Object.keys(steps);
const touchSteps = { move: '拖动左下 [摇杆] 走几步。', sprint: '把左下 [摇杆] 推到外圈，连续疾跑一秒。', sword: '点右下 [挥剑] 挥剑三次，按住可连砍，命中回复魔力并积累把控。', dash: '滑动摇杆选方向，点 [闪避] 冲刺。', dashStrike: '点 [闪避] 冲刺，紧接着点 [挥剑] 打出冲刺斩。', borrow: '回到入口试炼石碑旁，亮起后点 [交互] 借用秘典。', borrowedCast: '面向导雷桩，点右侧 [秘典] 按钮施放开门。', beacon: '下到地下层击败守卫，靠近终端点 [交互] 点亮信标。', craft: '点高亮的 [工坊]，写句话或选标签创造新魔法。', equip: '在魔法库里点击任意法术的 [装配] 按钮装进槽位。', cast: '进入任意试炼层或世界，点按或拖动右侧 [法术键] 施法一次。', overcharge: '按住右侧 [法术键] 约 0.55 秒松开，或攒满三层把控后点按打出过载。' };
const touchReturnHint = '全部信标点亮后点击左上「返营」返回据点。';
const touchFinishHint = '随时可点「暂停」或「工坊」调整构筑。';
const workshopSteps = ['craft', 'equip', 'cast'];
const returnHint = '全部信标点亮后按 M 返回据点。';
const finishHint = 'H 查看全部操作，T 暂停。';
const isT1 = s => s?.location === 'world' && s.mission?.id === 'T1';
const paused = s => s.world?.paused || s.world?.tacticalPaused || s.combat?.defeated;

/** 只处理合并后的快照和本地输入，进度记录交给挂载层保存。 */
export function createOnboardingState(saved = {}) {
  let step = order.includes(saved?.step) || ['return', 'complete', 'skipped'].includes(saved?.step)
    ? saved.step : 'waiting';
  let progress = Number.isFinite(saved?.progress) ? saved.progress : 0;
  let replay = saved?.replay === true;
  let initialLibrary = Array.isArray(saved?.initialLibrary) ? saved.initialLibrary : null;
  let workshopOpened = saved?.workshopOpened === true;
  let previous, stillSince;

  function enter(next, libraryAtStart = null) {
    step = next;
    progress = 0;
    stillSince = undefined;
    initialLibrary = libraryAtStart;
    workshopOpened = false;
  }

  function result() {
    return { step, number: order.indexOf(step) + 1, total: order.length, progress,
      completed: step === 'complete', replay, initialLibrary, workshopOpened };
  }

  function update(snapshot, { axes, workshop = false, blocked = false, toyMode = false } = {}) {
    const prev = previous;
    previous = snapshot;
    if (!snapshot || step === 'complete' || step === 'skipped') return result();
    const { location, profile, world, combat, library, mission } = snapshot;
    if (!replay && (profile?.trials?.T1?.skipped || profile?.trials?.T5?.skipped)) {
      enter('skipped');
      return result();
    }
    const cleared = profile?.trials?.T1?.cleared === true;
    const sameVisit = world && prev?.location === 'world' && prev.world?.id === world.id
      && prev.movement?.epoch === snapshot.movement?.epoch && prev.mission?.id === mission?.id
      && prev.mission?.runId === mission?.runId;

    if (location === 'camp' && (profile?.sparkAwakened || cleared)
        && (step === 'return' || (cleared && !replay && order.indexOf(step) < order.indexOf('craft')))) {
      enter('craft');
    }
    if (step === 'waiting' && isT1(snapshot) && (!cleared || replay)) enter('move');
    if (step === 'craft') {
      if (library && !initialLibrary) initialLibrary = library.map(skill => skill.id);
      workshopOpened ||= workshop;
      if (toyMode && workshopOpened && profile?.equipped?.q && profile.equipped.q !== prev?.profile?.equipped?.q) {
        enter('cast');
        return result();
      }
      if (workshopOpened && library?.some(skill => !initialLibrary.includes(skill.id))) enter('equip', initialLibrary);
      return result();
    }
    if (step === 'equip') {
      const equippedQ = profile?.equipped?.q;
      if (equippedQ && (!initialLibrary?.includes(equippedQ) || (toyMode && equippedQ !== prev?.profile?.equipped?.q)) && library?.some(skill => skill.id === equippedQ)) enter('cast');
      return result();
    }
    if (!sameVisit || (order.indexOf(step) < 8 && !isT1(snapshot))) {
      if (step === 'sprint') { progress = 0; stillSince = undefined; }
      return result();
    }
    const effects = combat?.effects ?? [];
    const fresh = (entries, old, match) => entries.filter(e => match(e) && !old?.some(item => item.id === e.id));
    const newEffects = match => fresh(effects, prev.combat?.effects, match);
    const borrowed = combat?.player?.borrowed;
    const cooldownRose = key => (world.cooldowns?.[key] ?? 0) > (prev.world?.cooldowns?.[key] ?? 0);
    switch (step) {
      case 'move':
      case 'sprint': {
        const distance = Math.max(0, world.distance - prev.world.distance) || 0;
        const moving = !blocked && !paused(snapshot) && !paused(prev) && distance > 0 && (axes?.x || axes?.y);
        if (step === 'move') {
          if (moving) progress += distance;
          if (progress >= 2) enter('sprint');
        } else if (!axes?.sprint || !(axes.x || axes.y) || blocked || paused(snapshot)) {
          progress = 0;
          stillSince = undefined;
        } else if (moving) {
          // 输入包与模拟帧不同频，短暂无位移的间隔由下一次确认移动补齐。
          progress += Math.max(0, snapshot.time - (stillSince ?? prev.time));
          stillSince = undefined;
          if (progress >= 1 - 1e-9) enter('sword');
        } else {
          stillSince ??= prev.time;
          if (snapshot.time - stillSince > 0.25) {
            progress = 0;
            stillSince = snapshot.time;
          }
        }
        break;
      }
      case 'sword':
        progress += newEffects(e => e.kind === 'slash').length;
        if (progress >= 3) enter('dash');
        break;
      case 'dash':
        if (newEffects(e => e.kind === 'dash').length) enter('dashStrike');
        break;
      case 'dashStrike':
        if (newEffects(e => e.kind === 'slash' && e.dashStrike).length) enter('borrow');
        break;
      case 'borrow':
        if (borrowed && (borrowed.until == null || borrowed.until > snapshot.time)) enter('borrowedCast');
        break;
      case 'borrowedCast': {
        const opened = prop => {
          const id = prop.id?.split(':').at(-1);
          return (id === 't1-rod' && prop.active) ||
            (id === 't1-arch-gate' && (prop.unlocked || prop.active));
        };
        if (mission?.id === 'T1' && (mission.completed || combat?.props?.some(opened) ||
            snapshot.entities?.some(opened))) enter('beacon');
        break;
      }
      case 'beacon':
        if (mission.completed || mission.restored?.length) enter('return');
        break;
      case 'cast':
        if (cooldownRose('q')) enter('overcharge');
        break;
      case 'overcharge':
        if (fresh(combat?.events ?? [], prev.combat?.events, e => e.type === 'overcharge-cast' && e.slot === 'q').length) enter('complete');
        break;
    }
    return result();
  }

  return {
    result, update,
    skip() { enter('skipped'); return result(); },
    reset() { enter('waiting'); previous = null; replay = true; return result(); },
  };
}

// 隐私模式既可能在读取属性时抛错，也可能只在写入时抛错。
function loadRecord(storage) {
  try { return JSON.parse((storage ?? globalThis.localStorage)?.getItem(storageKey) ?? 'null'); } catch { return null; }
}
function saveRecord(storage, record) {
  try { (storage ?? globalThis.localStorage)?.setItem(storageKey, JSON.stringify(record)); } catch {}
}

/** 探索时使用世界顶部布局，在据点和工坊使用独立浮层。 */
export function mountOnboardingTutorial({ doc, worldTop, storage, showEvent, showWorkshopToast, isBlocked, isWorkshopVisible, readAxes, onSkipRequest }) {
  const isTouch = () => doc?.documentElement?.dataset?.touchMode === '1';
  const make = (tag, text = '') => {
    const el = doc.createElement(tag);
    el.textContent = text;
    return el;
  };
  const get = id => doc.getElementById(id);
  const nav = get('hubWorkshopBtn')?.parentElement;
  const floatHost = get('playArea') ?? nav?.parentElement?.parentElement ?? worldTop?.parentElement ?? nav?.parentElement ?? worldTop;
  const replay = make('button', '基础教学');
  replay.type = 'button';
  replay.id = 'onboardingReplay';
  replay.className = 'hub-tab v4-onboarding-replay';
  nav?.append(replay);
  const card = make('section');
  card.id = 'onboardingTutorial';
  card.className = 'v4-panel';
  card.hidden = true;
  const head = make('div');
  const title = make('strong');
  const skip = make('button', '跳过教学');
  skip.type = 'button';
  const collapseBtn = make('button', '收起');
  collapseBtn.type = 'button';
  collapseBtn.className = 'onboarding-collapse-btn';
  collapseBtn.setAttribute('aria-label', '收起引导提示');
  collapseBtn.setAttribute('aria-expanded', 'true');
  const instruction = make('p');
  instruction.setAttribute('aria-live', 'polite');
  head.append(title, skip, collapseBtn);
  card.append(head, instruction);
  const machine = createOnboardingState(loadRecord(storage));
  let state = machine.result(), snapshot, lastText, lastWorkshop, lastTouchMode, disposed = false, collapsed = false;
  let spotlighted = new Set();
  function applyCollapsed() {
    card.classList?.toggle?.('is-collapsed', collapsed);
    collapseBtn.setAttribute?.('aria-expanded', String(!collapsed));
    collapseBtn.textContent = collapsed ? '展开' : '收起';
  }
  collapseBtn.onclick = () => {
    collapsed = !collapsed;
    applyCollapsed();
  };

  function setSpotlight(elements) {
    const next = new Set(elements.filter(Boolean));
    for (const el of spotlighted) {
      if (!next.has(el)) el.classList?.toggle?.('onboarding-spotlight', false);
    }
    for (const el of next) el.classList?.toggle?.('onboarding-spotlight', true);
    spotlighted = next;
  }

  const buttons = container => Array.from(container?.querySelectorAll?.('button') ?? []);
  const canEquipQ = btn => btn.dataset?.slot === 'q' && !btn.disabled && btn.getAttribute('aria-pressed') !== 'true';

  function touchGuidance(workshop) {
    const inCamp = snapshot?.location === 'camp';
    const inLibrary = get('hubWorkshop')?.dataset?.workshopView === 'library';
    const quickBar = get('v4QuickBar');
    const menuCollapsed = quickBar?.classList?.contains?.('is-menu-collapsed');
    const firstSkillBtn = () => doc.querySelector?.('#mobileSkillWheel button') ?? get('mobileSkillWheel');
    switch (state.step) {
      case 'move':
      case 'sprint':
        return [touchSteps[state.step], [get('mobileJoystickBase')]];
      case 'sword':
        return [touchSteps.sword, [get('mobileAttackBtn')]];
      case 'dash':
        return [touchSteps.dash, [get('mobileDashBtn')]];
      case 'dashStrike':
        return [touchSteps.dashStrike, [get('mobileDashBtn'), get('mobileAttackBtn')]];
      case 'borrow':
      case 'beacon':
        return [touchSteps[state.step], [get('mobileInteractBtn')]];
      case 'borrowedCast':
        if (!snapshot?.combat?.player?.borrowed) return ['靠近试炼石碑，点高亮的 [交互] 借用秘典。', [get('mobileInteractBtn')]];
        return [touchSteps.borrowedCast, [get('mobileBorrowedBtn')]];
      case 'craft': {
        if (!workshop) {
          if (inCamp) {
            return ['点高亮的【造法工坊】，写句话就能造出专属魔法。', [get('hubWorkshopBtn')]];
          }
          if (menuCollapsed && get('v4MobileMenuToggle')) {
            return ['点左上高亮的 [☰] 展开菜单，再点 [工坊] 造魔法。', [get('v4MobileMenuToggle')]];
          }
          if (get('v4QuickWorkshop')) {
            return ['点高亮的 [工坊]，写句话就能造出专属魔法。', [get('v4QuickWorkshop')]];
          }
          return [touchSteps.craft, [get('magicButton')]];
        }
        if (inLibrary) return ['点上方高亮的【造法工坊】标签页，进入造法界面。', [get('workshopCreateTab') ?? get('hubWorkshopBtn')]];
        if (get('researchRequest')?.value?.trim()) {
          return ['描述已写好！点高亮的【AI 生成魔法】或【快速本地生成】。',
            [get('researchStart'), get('offlineForgeBtn')].filter(Boolean)];
        }
        return ['输入想造的魔法，点高亮的【AI 生成魔法】或【快速本地生成】。',
          [get('researchRequest'), get('researchStart')].filter(Boolean)];
      }
      case 'equip': {
        if (!workshop) {
          if (inCamp) return ['新魔法已入库！点高亮的【魔法库】装到槽位。', [get('hubLibraryBtn') ?? get('hubWorkshopBtn')]];
          if (menuCollapsed && get('v4MobileMenuToggle')) {
            return ['先点左上高亮的 [☰]，再进 [工坊] 装配魔法。', [get('v4MobileMenuToggle')]];
          }
          return ['点高亮的 [工坊]，去魔法库装配刚造的魔法。', [get('v4QuickWorkshop') ?? get('magicButton')]];
        }
        if (inLibrary) return ['在魔法卡片上点高亮的 [Q] 完成装配。', [buttons(get('magicList')).find(canEquipQ)]];
        return ['点上方高亮的【魔法库】标签页，把魔法装进 [Q] 槽。', [get('workshopLibraryTab')]];
      }
      case 'cast': {
        if (inCamp) {
          if (get('hubRift')?.hidden === false) {
            return ['点高亮的出击按钮进入试炼，再点右下法术键施放。',
              [buttons(get('trialCards')).find(btn => !btn.disabled && btn.classList?.contains('primary'))]];
          }
          return ['已装进 [Q] 槽！点高亮的【裂隙大厅】准备出发。',
            [buttons(nav).find(btn => btn.dataset?.hubTab === 'rift')]];
        }
        if (workshop) return ['已装进 [Q] 槽！点高亮的【返回探索】回到战场。', [get('closeWorldWorkshop')]];
        return [touchSteps.cast, [firstSkillBtn()]];
      }
      case 'overcharge':
        if (inCamp) return ['进入任意试炼层或世界，长按右下 [法术键] 蓄力施放。', []];
        return [touchSteps.overcharge, [firstSkillBtn()]];
    }
    return [touchSteps[state.step] ?? touchSteps.cast, []];
  }

  function guidance(workshop) {
    const inCamp = snapshot?.location === 'camp';
    if (isTouch()) return touchGuidance(workshop);
    const inLibrary = get('hubWorkshop')?.dataset?.workshopView === 'library';
    switch (state.step) {
      case 'craft': {
        if (doc?.documentElement?.dataset?.toyMode === '1') {
          if (!workshop) return ['点高亮的【法术创造 · 造法工坊】（或按 [R]），写句话就能造出专属魔法。', [inCamp ? get('hubWorkshopBtn') : get('magicButton')]];
          if (inLibrary) return ['点上方高亮的【造法工坊】标签页，进入造法界面。', [get('workshopCreateTab') ?? get('hubWorkshopBtn')]];
          if (get('researchRequest')?.value?.trim()) {
            return ['描述已写好！点击高亮的【AI 生成魔法】或【快速本地生成】。',
              [get('researchStart'), get('offlineForgeBtn')].filter(Boolean)];
          }
          return ['输入想造的魔法，点击高亮的【AI 生成魔法】或【快速本地生成】。',
            [get('researchRequest'), get('researchStart')].filter(Boolean)];
        }
        if (!workshop) return inCamp
          ? ['点击左侧高亮的【法术创造 · 造法工坊】（或按 [R]），进入法术工坊。', [get('hubWorkshopBtn')]]
          : ['按 [R] 打开法术工坊，或点右上角「法术工坊 [R]」准备造法。', [get('magicButton')]];
        if (inLibrary) return ['你正在魔法库页：先点顶部高亮的【✦ 造法工坊】，再开始制作第一道魔法。',
          [get('workshopCreateTab') ?? get('hubWorkshopBtn')]];
        const jobs = get('researchJobs');
        const researchJobs = snapshot.research?.jobs;
        const pending = researchJobs?.some(job => job.status === 'running' || (job.status === 'ready'
          && !snapshot.library?.some(skill => skill.id === job.candidate?.id)));
        const unadoptedCard = !researchJobs && buttons(jobs).some(btn => btn.closest?.('.job-ready'));
        const manuals = buttons(get('trialManualsPanel')).filter(btn => !btn.disabled);
        if (pending || unadoptedCard) {
          return ['魔法正在后台研发（约十余秒，稍候自动入库）；也可以点击右侧「前哨制式秘典」的【刻录入库】快速获得。', [jobs, ...manuals]];
        }
        if (get('researchRequest')?.value?.trim()) {
          return ['构思已填入！点击高亮的【发起后台研究】开始生成魔法；想直接试用制式技能，也可点右侧「前哨制式秘典」的【刻录入库】。',
            [get('researchStart'), ...manuals]];
        }
        const compass = get('spellCompass');
        const compassVisible = Boolean(compass) && !compass.hidden && !compass.closest?.('.compass-panel')?.hidden;
        if (compassVisible) {
          const selected = buttons(compass).some(btn => btn.getAttribute('aria-pressed') === 'true');
          return ['① 在「选标签」点选元素与形态 → ② 点【填入描述框】 → ③ 点【发起后台研究】。（右侧「前哨制式秘典」点【刻录入库】也可直接入库）',
            [selected ? null : compass, get('applyTagsBtn')]];
        }
        return ['写一句话描述魔法（或点【换个灵感】/展开「选标签拼魔法」），再点【发起后台研究】。（右侧「前哨制式秘典」点【刻录入库】也可直接入库）',
          [get('researchRequest'), get('rollIdeaBtn'), get('researchStart')].filter(Boolean)];
      }
      case 'equip': {
        if (!workshop) return inCamp
          ? ['新魔法已入库！点击左侧高亮的【魔法库 · 术式装配】（或按 [R]），准备装配到 [Q] 槽。', [get('hubLibraryBtn') ?? get('hubWorkshopBtn')]]
          : ['新魔法已就绪！按 [R] 打开法术工坊，去魔法库点击【Q】完成装配。', [get('magicButton')]];
        if (inLibrary) return ['在魔法库卡片底部操作栏中，点击高亮的【Q】按钮，把魔法装配到 [Q] 槽（变成 ✓ Q 即完成）。',
          [buttons(get('magicList')).find(canEquipQ)]];
        const readyQ = buttons(get('researchJobs')).find(btn => canEquipQ(btn) && btn.closest?.('.job-ready'));
        const tab = get('workshopLibraryTab');
        return readyQ
          ? ['新魔法已做好！点击上方高亮的【▣ 魔法库】标签页（或直接点完成卡上的【Q】按钮）装配。', [tab, readyQ]]
          : ['新魔法已入库！点击上方高亮的【▣ 魔法库】标签页，去把魔法装到 [Q] 槽。', [tab]];
      }
      case 'cast':
        if (inCamp) {
          if (get('hubRift')?.hidden === false) {
            return ['点击任意试炼层（如 T1【重玩练习】）或世界卡片的出击按钮入场，瞄准后按 [Q] 施法！',
              [buttons(get('trialCards')).find(btn => !btn.disabled && btn.classList?.contains('primary'))]];
          }
          return ['已装上 [Q] 槽！先点击左侧高亮的【裂隙大厅 · 出行入口】，再选任意试炼层或世界进入。',
            [buttons(nav).find(btn => btn.dataset?.hubTab === 'rift')]];
        }
        if (workshop) return ['已装上 [Q] 槽！点击高亮的【返回探索 (Esc / R)】回到战场，鼠标瞄准地面或敌人按 [Q] 施法。',
          [get('closeWorldWorkshop')]];
        break;
      case 'borrowedCast':
        if (!snapshot?.combat?.player?.borrowed) return ['先靠近试炼石碑按 [F] 重新借用，再按 [V] 击中导雷桩。', []];
        break;
      case 'overcharge':
        if (inCamp) return ['再进入任意试炼层或世界，练习 [Q] 过载施法。', []];
        break;
    }
    return [steps[state.step], []];
  }

  function render(force = true) {
    if (disposed) return;
    const show = Boolean(state.number && snapshot && (state.number > 8 || isT1(snapshot)));
    const workshop = Boolean(isWorkshopVisible?.());
    const workshopChanged = workshop !== lastWorkshop;
    lastWorkshop = workshop;
    const workshopAllowed = !workshop || workshopSteps.includes(state.step);
    const inCampOrWorkshop = snapshot?.location === 'camp' || workshop;
    const worldPaused = !inCampOrWorkshop && show && paused(snapshot);
    const hidden = !show || worldPaused || !workshopAllowed || Boolean(isBlocked?.());
    const visibilityChanged = card.hidden !== hidden;
    if (visibilityChanged) card.hidden = hidden;
    const host = inCampOrWorkshop ? floatHost : worldTop;
    const hostChanged = state.number && host && card.parentElement !== host;
    if (state.number) {
      if (hostChanged) {
        if (inCampOrWorkshop) host.append(card);
        else host.insertBefore(card, host.firstChild ?? null);
      }
      if (card.classList?.contains('is-floating') !== inCampOrWorkshop) {
        card.classList?.toggle?.('is-floating', inCampOrWorkshop);
      }
    }
    if (hidden) {
      if (spotlighted.size) setSpotlight([]);
      return;
    }
    const touchChanged = isTouch() !== lastTouchMode;
    lastTouchMode = isTouch();
    if (force || visibilityChanged || hostChanged || workshopChanged || touchChanged) {
      const [line, targets] = guidance(workshop);
      const heading = '第 ' + state.number + ' / ' + state.total + ' 步' + (state.step === 'sword' ? ' · ' + state.progress + ' / 3 剑' : '');
      if (title.textContent !== heading) title.textContent = heading;
      if (lastText !== line) {
        instruction.replaceChildren(...line.split(/(\[[^\]]+\])/u).filter(Boolean).map(part =>
          part.startsWith('[') ? make('kbd', part.slice(1, -1)) : make('span', part)));
        lastText = line;
      }
      setSpotlight(targets);
    }
  }

  function sync(next) {
    const prior = state, leftWorld = snapshot?.location === 'world' && next.location !== 'world';
    snapshot = next;
    const workshop = isWorkshopVisible?.();
    const walking = prior.step === 'move' || prior.step === 'sprint';
    state = machine.update(next, { axes: walking && readAxes?.(), workshop, blocked: walking && (workshop || isBlocked?.()),
      toyMode: doc?.documentElement?.dataset?.toyMode === '1' });
    if (prior.step !== state.step || prior.workshopOpened !== state.workshopOpened || (leftWorld && prior.progress)) saveRecord(storage, state);
    if (workshop && prior.step !== state.step && ['equip', 'cast'].includes(state.step)) {
      showWorkshopToast?.(steps[state.step].replace(/[\[\]]/gu, ''));
    }
    if (prior.step !== state.step && state.step === 'return') showEvent?.(isTouch() ? touchReturnHint : returnHint);
    if (prior.step !== state.step && state.completed) showEvent?.(isTouch() ? touchFinishHint : finishHint);
    render();
  }

  replay.onclick = () => {
    state = machine.reset();
    saveRecord(storage, state);
    showEvent?.('进入第一试炼层后开始');
    if (snapshot) sync(snapshot);
  };
  skip.onclick = () => {
    const completeSkip = () => {
      state = machine.skip();
      saveRecord(storage, state);
      render();
    };
    if (typeof onSkipRequest === 'function') {
      onSkipRequest({ dismissOnly: completeSkip, completeSkip });
      return;
    }
    completeSkip();
  };
  const onMenuToggle = () => render(true);
  doc?.addEventListener?.('ashwood:hud-menu-toggle', onMenuToggle);
  return { sync, visibility: () => render(false), refresh: () => render(), skip() {
    state = machine.skip();
    saveRecord(storage, state);
    render();
  }, dispose() {
    disposed = true;
    doc?.removeEventListener?.('ashwood:hud-menu-toggle', onMenuToggle);
    setSpotlight([]);
    replay.onclick = skip.onclick = collapseBtn.onclick = null;
    replay.remove();
    card.remove();
  } };
}
