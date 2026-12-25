import { moveOnSurfaces, isSolidObstacle, sameSurface } from './space.mjs';
import { GENERATOR_VERSION_V4, terrainAt } from './generator.mjs';
import { WEAPONS } from './economy.mjs';

export const mobilityDefaults = Object.freeze({
  dashCharges: 2, dashMaxCharges: 2, dashRechargeAt: 0, dashUntil: 0, dashX: 0, dashY: 0,
  dashStrikeUntil: 0, lungeUntil: 0, lungeX: 0, lungeY: 0, lungeSpeed: 0,
  combatMoveUntil: 0, poiseUntil: 0, perfectDodgeUntil: 0, perfectDodgeCooldownUntil: 0,
});

const positiveScale = value => Number.isFinite(value) && value > 0 ? value : 1;
export function playerSpeedScale(player, options = {}) {
  if (options.speedScale != null) return positiveScale(options.speedScale);
  const hasteAt = options.time ?? player._simTime;
  const haste = hasteAt !== undefined && player.buffs?.haste?.until > hasteAt
    ? player.buffs.haste.amount
    : 0;
  return positiveScale(player.bonuses?.moveSpeedScale) * positiveScale(player.zone?.moveSpeedScale) * (1 + haste);
}

export function stepDashState(p, time) {
  const max = p.dashMaxCharges ?? 2;
  p.dashCharges ??= max;
  while (p.dashCharges < max && p.dashRechargeAt <= time) {
    p.dashCharges++;
    p.dashRechargeAt = p.dashCharges === max ? 0 : p.dashRechargeAt + 1.8;
  }
}

function incomingThreat(p, time, threats) {
  const near = (e, radius) => sameSurface(p, e) && Math.hypot(p.x - e.x, p.y - e.y) <= radius;
  return threats.enemies?.some(e => e.hp > 0 && near(e, 4.8)
    && (e.rush > time || (e.windup > time && e.windup - time <= .5)))
    || threats.projectiles?.some(b => b.team === 'enemy' && b.until > time && near(b, 2.8))
    || threats.effects?.some(e => e.kind === 'telegraph' && e.until > time && e.until - time <= .55 && near(e, e.radius + .6));
}

// Movement durations follow acknowledged input. Invulnerability and rewards use the combat clock.
export function startDash(p, dir, time, threats = {}, motionTime = time) {
  stepDashState(p, time);
  if (p.fall || p.lift || p.dashCharges < 1 || motionTime + 1e-9 < (p.dashUntil || 0) - .04) return false;
  let x = dir?.dx ?? dir?.x, y = dir?.dy ?? dir?.y;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Math.hypot(x, y)) {
    x = p.aimX ?? 1; y = p.aimY ?? 0;
  }
  const length = Math.hypot(x, y) || 1;
  if (p.dashCharges === (p.dashMaxCharges ?? 2)) p.dashRechargeAt = time + 1.8;
  p.dashCharges--;
  p.dashX = x / length; p.dashY = y / length; p.dashUntil = motionTime + .18;
  p.lungeUntil = 0;
  p.invulnerable = Math.max(p.invulnerable || 0, time + .26);
  (p.cooldowns ??= {}).melee = Math.min(p.cooldowns.melee || 0, time);
  if (p.comboUntil > time) p.comboUntil = Math.max(p.comboUntil, time + 1.45);
  p.dashStrikeUntil = time + .65;
  if (time >= (p.perfectDodgeCooldownUntil || 0) && incomingThreat(p, time, threats)) {
    p.perfectDodgeCooldownUntil = time + .55; p.perfectDodgeUntil = time + .6;
    p.mana = Math.min(p.maxMana, p.mana + 18);
    p.focusStacks = Math.min(3, (p.focusUntil > time ? p.focusStacks || 0 : 0) + 1);
    p.focusUntil = time + 10;
    p.dashRechargeAt = Math.max(time, p.dashRechargeAt - .9);
    stepDashState(p, time);
  }
  return true;
}

/** 客户端预测与服务端按相同输入时长、移速倍率和碰撞路径推进。 */
export function advanceLift(player,time){
  const lift=player.lift;
  if(!Number.isFinite(lift?.startedAt)||!(lift.duration>0))return;
  const t=Math.max(0,Math.min(1,(time-lift.startedAt)/lift.duration));
  player.z=lift.fromZ+(lift.toZ-lift.fromZ)*t;
}

export function advanceMovement(space,player,input,dt,obstacles=[],options={}){
  if((!space&&!options.move)||player.fall)return;
  if(player.lift){advanceLift(player,(options.time??player._simTime??0)+dt);return;}
  const move = options.move ?? ((dx,dy) => moveOnSurfaces(space,player,dx,dy,.3,obstacles));
  const time = options.time ?? player._simTime ?? 0;
  const end = time + dt;
  let cursor = time;
  // Consume only the portion of this frame inside the action window.
  if (player.lungeUntil > cursor) {
    const duration = Math.min(end, player.lungeUntil) - cursor;
    move(player.lungeX * player.lungeSpeed * duration, player.lungeY * player.lungeSpeed * duration);
    cursor += duration;
  } else if (player.dashUntil > cursor) {
    const duration = Math.min(end, player.dashUntil) - cursor;
    move(player.dashX * 18.5 * duration, player.dashY * 18.5 * duration);
    cursor += duration;
  }
  if (cursor >= end) return;
  const x=Math.max(-1,Math.min(1,Number(input.x)||0)),y=Math.max(-1,Math.min(1,Number(input.y)||0));
  if(!x&&!y)return;
  // Before charge state was introduced, snapshots used zone as the final speed override.
  const legacyOverride = player.dashMaxCharges == null ? player.zone?.moveSpeedScale : null;
  const debuff = player.rootUntil>cursor ? .18 : player.snaredUntil>cursor ? .48 : player.frostSlowUntil>cursor ? .62 : 1;
  let scale = playerSpeedScale(player,{speedScale:options.speedScale??legacyOverride,time:cursor})*debuff;
  const terrain = space?.terrainOptions;
  if (options.speedScale == null && terrain?.version === GENERATOR_VERSION_V4 && terrain.worldKind === 'persistent') {
    if (Number.isFinite(terrain.seedNum) && Math.abs(player.z ?? 0) < .45 && (!player.surfaceId || player.surfaceId === 'terrain')
        && terrainAt(terrain.seedNum,player.x,player.y,terrain).path) scale *= 1.12;
    if (player.bounceUntil > cursor) scale *= 1.25;
    else if (player.slipstreamUntil > cursor) scale *= 1.1;
  }
  const length=Math.max(1,Math.hypot(x,y));
  const walk = options.walkSpeed ?? 7.5;
  const remaining = cursor === time ? dt : end - cursor;
  const slow = Math.min(remaining, Math.max(0, (options.combatMoveUntil ?? player.combatMoveUntil ?? 0) - cursor));
  const sprint = input.sprint && space;
  const walkFor = sprint ? slow : remaining;
  const runFor = remaining - walkFor;
  if (walkFor > 0) move(x/length*(walk*scale)*walkFor,y/length*(walk*scale)*walkFor);
  if (runFor > 0) move(x/length*(11.5*scale)*runFor,y/length*(11.5*scale)*runFor);
}

/** Rebuild from an acknowledged position, replaying only inputs not yet simulated. */
export class MovementPrediction {
  constructor(session){this.session=session;this.epoch=null;this.sequence=0;this.pending=[];this.position=null;this.owner=null;this.claiming=false;this.suspended=false;this.used=false;this.actions=[];this.actionId=0;this.windowWaiters=new Set();this.unackedSince=null;}
  get canSendInput(){return this.claiming||this.owner===this.session;}
  /** A physical key/click starts a new stream when this page needs control. */
  beginInput(){
    if(!this.epoch||!this.position||this.canSendInput)return;
    if(this.used)this.session=crypto.randomUUID();
    this.sequence=0;this.pending=[];this.baseSession=this.owner;
    this.actions=[];this.actionId=0;this.unackedSince=null;
    this.claiming=true;this.suspended=false;this.used=true;
  }
  /** 当单向输入持续超时积压或连续发送失败时，丢弃死队列并用新控制会话从权威状态重同步。 */
  recoverStaleQueue(){
    if(!this.pending.length&&!this.actions.length)return false;
    this.pending=[];this.actions=[];this.actionId=0;this.sequence=0;this.unackedSince=null;
    if(this.epoch&&this.position){
      if(this.used||this.session)this.session=crypto.randomUUID();
      this.baseSession=this.owner;this.claiming=true;this.suspended=false;this.used=true;
    }
    for(const check of this.windowWaiters)check();
    return true;
  }
  /** Reject only the current request stream; late responses cannot reset a newer one. */
  receipt(result,packet){
    if(result.inputAccepted!==false||packet.epoch!==this.epoch||packet.session!==this.session)return false;
    const nextOwner=result.movement?.session??null;
    if(result.movement&&nextOwner===this.session)return false;
    const changed=this.canSendInput||this.pending.length>0;
    this.pending=[];this.sequence=0;this.claiming=false;this.suspended=true;
    this.actions=[];this.actionId=0;
    this.owner=nextOwner;
    for(const check of this.windowWaiters)check();
    return changed;
  }
  reconcile(snapshot){
    const epoch=snapshot.movement?.epoch??null;
    if(epoch!==this.epoch||!snapshot.world){this.epoch=epoch;this.sequence=0;this.pending=[];this.actions=[];this.actionId=0;this.owner=null;this.claiming=false;this.suspended=false;this.used=false;this.unackedSince=null;this.lastAck=0;}
    this.position=snapshot.world;this.space=snapshot.space??this.space;
    this.time=snapshot.time;
    this.combatMoveUntil=snapshot.movement?.combatMoveUntil??this.position?.combatMoveUntil;
    this.combatTime=snapshot.movement?.time??snapshot.time;
    this.meleeReadyAt=snapshot.movement?.meleeReadyAt??this.position?.cooldowns?.melee??0;
    this.threats=snapshot.combat??{};
    this.skills=snapshot.combat?.skills??[];
    if(this.position)predictionForPose.set(this.position,this);
    if(this.position?.cooldowns)this.position.cooldowns={...this.position.cooldowns};
    this.obstacles=[...(snapshot.entities||[]).filter(e=>['tree','rock'].includes(e.kind)),...(snapshot.combat?.props||[])].filter(o=>isSolidObstacle(o,snapshot.time));
    if(!this.position){for(const check of this.windowWaiters)check();return false;}
    const owner=snapshot.movement?.session??null;
    const lost=owner!==this.session&&(this.owner===this.session||this.claiming&&owner!==this.baseSession);
    if(lost){this.pending=[];this.sequence=0;this.actions=[];this.actionId=0;this.claiming=false;this.suspended=true;this.unackedSince=null;this.lastAck=0;}
    this.owner=owner;if(owner===this.session)this.claiming=false;
    const ack=owner===this.session?snapshot.movement.ack:0;
    this.pending=this.pending.filter(command=>command.seq>ack);
    this.actions=this.actions.filter(a=>owner!==this.session||a.id>(snapshot.movement.actionAck??0));
    const wallNow=Date.now();
    if((owner===this.session||this.claiming)&&this.pending.length){
      if(ack>(this.lastAck??0)){this.lastAck=ack;this.unackedSince=wallNow;}
      else this.unackedSince??=wallNow;
      if(wallNow-this.unackedSince>3000){
        this.recoverStaleQueue();
        return lost;
      }
    }else{this.lastAck=ack;this.unackedSince=null;}
    let i=0;
    for(const command of this.pending){
      while(i<this.actions.length&&this.actions[i].seq<command.seq)this.applyAction(this.actions[i++]);
      this.apply(command);
    }
    while(i<this.actions.length)this.applyAction(this.actions[i++]);
    for(const check of this.windowWaiters)check();
    return lost;
  }
  /** 动作只改变预测器维护的移动窗口。旧快照重放时回到同一输入边界。 */
  applyAction(edge){
    const p=this.position;
    if(edge.type==='activate')return;
    if(edge.type==='cast'){
      const skill=edge.slot==='borrowed'?p.borrowed?.skill:this.skills.find(s=>s.slot===edge.slot);
      const cd=edge.slot==='borrowed'?'borrowed:'+skill?.id:edge.slot;
      if(!skill||p.cooldowns?.[cd]>this.combatTime||p.mana<(skill.manaCost??0))return;
      this.combatMoveUntil=this.time+.5;
      return;
    }
    if(this.meleeReadyAt>this.combatTime+1e-9)return;
    const weapon=p.weapon??'balanced',cfg=WEAPONS[weapon]??WEAPONS.balanced;
    this.meleeReadyAt=this.combatTime+cfg.cooldown*(p.mistCorrosion>=70?1.35:p.mistCorrosion>=30?1.2:1);
    this.combatMoveUntil=this.time+(weapon==='rapier'?.18:.5);
    const dx=edge.target.x-p.x,dy=edge.target.y-p.y,len=Math.hypot(dx,dy);
    const x=len?dx/len:1,y=len?dy/len:0;
    const lunge=p.dashStrikeUntil>0&&p.dashStrikeUntil>=this.combatTime&&
      (edge.type!=='hold'||p.dashX*x+p.dashY*y>=.2);
    p.dashStrikeUntil=0;
    if(lunge){
      p.dashUntil=0;p.lungeX=x;p.lungeY=y;
      p.lungeSpeed=weapon==='rapier'?24:weapon==='greatsword'?16:16.5;
      p.lungeUntil=this.time+(weapon==='greatsword'?.15:.16);
    }
  }
  /** 后续心跳携带相同动作序号，HTTP 与 SSE 乱序均不能改写其输入锚点。 */
  queueAction(type,data){
    if(!this.canSendInput||!this.position)return;
    const aim=type==='cast'?data.target:data;
    if(type!=='activate'&&(!Number.isFinite(aim?.x)||!Number.isFinite(aim?.y)))return;
    const edge={type,id:++this.actionId,seq:this.sequence};
    if(type!=='activate'){
      const {x,y,z,id,surfaceId}=aim;
      edge.target={x,y,z,id,surfaceId};
    }
    if(type==='attack'&&this.predictsHold)edge.predictsHold=true;
    if(type==='cast'){edge.slot=data.slot;edge.overcharged=data.overcharged===true;}
    this.actions.push(edge);this.applyAction(edge);
    return edge;
  }
  apply(command){
    const p=this.position;
    const accepted=!command.dash||startDash(p,command.dash,this.combatTime,this.threats,this.time);
    if(command.dash&&accepted)this.meleeReadyAt=this.combatTime;
    advanceMovement(this.space,p,command,command.dt,this.obstacles,{time:this.time,combatMoveUntil:this.combatMoveUntil});
    this.time+=command.dt;this.combatTime+=command.dt;
    if(p.dashMaxCharges!=null)stepDashState(p,this.combatTime);
    return accepted;
  }
  advance(input,dt){
    if(!this.position||!this.epoch||this.suspended)return;
    const idle=!input.x&&!input.y&&!input.dash;
    if(idle&&(!this.canSendInput||(!(this.position.dashUntil>this.time)&&!(this.position.lungeUntil>this.time)&&!(this.combatMoveUntil>this.time)&&!((this.position.dashCharges??2)<(this.position.dashMaxCharges??2)))))return;
    if(!this.canSendInput)this.beginInput();
    // Split long render intervals without discarding their elapsed time. Rendering
    // still uses the final pose once per rAF, never an intermediate fixed substep.
    let dash=input.dash;
    while(dt>1e-9){
      const step=Math.min(.05,dt),command={seq:++this.sequence,dt:step,x:input.x||0,y:input.y||0,sprint:Boolean(input.sprint)};
      if(dash){command.dash={dx:dash.dx??dash.x??command.x,dy:dash.dy??dash.y??command.y};dash=null;}
      if(!this.apply(command))delete command.dash;
      this.pending.push(command);
      dt-=step;
    }
  }
  /** 限制每包的时长命令和动作数量；后续命令不能越过尚未装入本包的动作。 */
  packetPrefix(limit=this.sequence){
    limit=Math.min(limit,this.actions[32]?.seq??Infinity);
    const commands=[];
    for(const c of this.pending){if(c.seq>limit||commands.length===128)break;commands.push(c);}
    const seq=commands.at(-1)?.seq??limit,actions=[];
    for(const a of this.actions){if(a.seq>seq||actions.length===32)break;actions.push(a);}
    return {epoch:this.epoch,session:this.session,claim:this.claiming,baseSession:this.baseSession??null,commands,seq,
      ...(actions.length?{actions}:{})};
  }
  packet(){
    const packet=this.packetPrefix();
    Object.defineProperty(packet,'recover',{value:()=>this.recoverStaleQueue()});
    Object.defineProperty(packet,'prepareAction',{value:(type,data)=>{
      if(type!=='attack'&&type!=='cast'&&type!=='activate')return;
      // 按钮交互也是本页的真实输入，先接管再给动作编号。
      if(type==='activate'||type==='cast')this.beginInput();
      const edge=this.queueAction(type,data);
      const seq=this.sequence;
      const refresh=()=>{
        const prefix=this.packetPrefix(seq);
        if(prefix.seq<seq||edge&&this.actions.includes(edge)&&!prefix.actions?.includes(edge))return false;
        delete packet.actions;Object.assign(packet,prefix);
        if(edge)packet.actionId=edge.id;
        return true;
      };
      if(refresh())return;
      // 极端积压由既有单飞心跳逐包消化，等动作所在前缀可传输后才完成 POST。
      return new Promise((resolve,reject)=>{
        const finish=error=>{
          this.windowWaiters.delete(check);clearTimeout(timer);
          if(error){
            const index=edge?this.actions.indexOf(edge):-1;
            if(index>=0){
              this.actions.splice(index,1);this.actionId--;
              for(let i=index;i<this.actions.length;i++)this.actions[i].id--;
            }
            reject(new Error(error));
          }else resolve();
        };
        const check=()=>{
          if(!this.position||!this.canSendInput||this.session!==packet.session||this.epoch!==packet.epoch)finish('当前操控会话已结束');
          else if(refresh())finish();
        };
        const timer=setTimeout(()=>finish('移动指令尚未确认，请重试操作'),5000);
        this.windowWaiters.add(check);
      });
    }});
    return packet;
  }
}

// 引导层只提交真实的长按续刀；首刀和施法由实际发出的 POST 记录。
const predictionForPose=new WeakMap();
export function predictHeldMelee(pose,target){predictionForPose.get(pose)?.queueAction('hold',target);}
export function enableHeldMelee(pose,enabled){const p=predictionForPose.get(pose);if(p)p.predictsHold=enabled;}
