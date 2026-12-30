const SLOT_KEYS={KeyQ:'q',KeyE:'e',Digit1:'1',Digit2:'2',Digit3:'3',Digit4:'4'};
const MOVE_KEYS=new Set(['KeyW','KeyA','KeyS','KeyD','ArrowUp','ArrowDown','ArrowLeft','ArrowRight','ShiftLeft','ShiftRight']);

// Physical and touch controls share one movement and combat input stream.
export function createInput({canvas,view,action,changed,intent=()=>{}}){
  const keys=new Set();
  let attackHeld=false,suspendUntilDashEnd=false,inputRevision=0;
  let virtualAxes={x:0,y:0,sprint:false},virtualTarget=null,virtualAttackHeld=false;
  const isTouchPointer=e=>e.pointerType==='touch'&&document.documentElement?.dataset?.touchMode==='1';
  const input={pointer:null,attack:false,
    axes(){
      const sprint=keys.has('ShiftLeft')||keys.has('ShiftRight');
      if(Math.hypot(virtualAxes.x,virtualAxes.y)>0.01)return {...virtualAxes,sprint:Boolean(virtualAxes.sprint||sprint)};
      return{x:(keys.has('KeyD')||keys.has('ArrowRight')?1:0)-(keys.has('KeyA')||keys.has('ArrowLeft')?1:0),y:(keys.has('KeyS')||keys.has('ArrowDown')?1:0)-(keys.has('KeyW')||keys.has('ArrowUp')?1:0),sprint};
    },
    setVirtualAxes({x=0,y=0,sprint=false}={}){
      x=Number.isFinite(x)?x:0;y=Number.isFinite(y)?y:0;sprint=Boolean(sprint);
      const mag=Math.hypot(x,y);
      if(mag>1){x/=mag;y/=mag;}
      if(x===virtualAxes.x&&y===virtualAxes.y&&sprint===virtualAxes.sprint)return;
      virtualAxes={x,y,sprint};if(x||y)intent();changed();
    },
    setVirtualTarget(target){virtualTarget=target??null;},
    getVirtualTarget(){return virtualTarget;},
    triggerAction(name,payload){
      if(name==='attack-end'){
        virtualAttackHeld=false;attackHeld=false;suspendUntilDashEnd=false;input.attack=false;changed();return;
      }
      if(name==='attack-start'||name==='dash'){
        const v=view();if(v.paused||v.tacticalPaused||!v.inWorld)return;
        if(name==='attack-start'){
          virtualAttackHeld=true;attackHeld=true;suspendUntilDashEnd=false;input.attack=true;
          intent();changed();action('attack',payload??virtualTarget??input.pointer);
        }else{
          if(attackHeld){suspendUntilDashEnd=true;input.attack=false;}
          intent();action('dash',payload??input.axes());
        }
      }else if(['charge','release','cancel-charge','activate','zoom','clear'].includes(name))action(name,payload);
    },
    clear(){keys.clear();virtualAxes={x:0,y:0,sprint:false};virtualTarget=null;virtualAttackHeld=false;attackHeld=false;suspendUntilDashEnd=false;input.attack=false;changed();},
    packet(world,scene,movement){
      if(suspendUntilDashEnd){
        if(!attackHeld)suspendUntilDashEnd=false;
        else if(!((movement?.position?.dashUntil??0)>(movement?.time??0)+0.005)){
          suspendUntilDashEnd=false;
          input.attack=true;
        }
      }
      const pick=input.attack?(scene.meleeAim??scene.ground):scene.ground;
      const target=virtualTarget??(input.pointer?pick.call(scene,input.pointer.x,input.pointer.y):null);
      const canAttack=input.attack&&Boolean(target);
      // 即使原地松手也有独立序号，超时迟到的旧按键包不能重新按下。
      return{...input.axes(),inputRevision:++inputRevision,paused:view().paused,movement:movement.packet(),attack:canAttack,attackHold:Boolean(attackHeld&&canAttack),...(target&&world?{aimX:target.x-world.x,aimY:target.y-world.y,targetX:target.x,targetY:target.y,targetZ:target.z,surfaceId:target.surfaceId,...(target.id!=null?{targetId:target.id}:{})}:{})};
    }
  };
  document.addEventListener('keydown',e=>{
    if(/INPUT|TEXTAREA|SELECT/.test(e.target.tagName))return;
    const v=view();
    if(v.workshop&&v.inWorld&&(e.code==='Escape'||e.code==='KeyR')){e.preventDefault();if(!e.repeat)action('close-workshop');return;}
    if(v.inWorld&&e.code==='KeyK'){e.preventDefault();if(!e.repeat)action('telemetry');return;}
    if(v.paused)return;
    if(v.inWorld&&(e.code==='KeyT'||e.code==='KeyG')){
      e.preventDefault();
      if(!e.repeat)action(e.code==='KeyT'?'toggle-pause':'toggle-inspect');
      return;
    }
    if(v.tacticalPaused&&(MOVE_KEYS.has(e.code)||SLOT_KEYS[e.code]||e.code==='Space'||e.code==='KeyF')){
      e.preventDefault();return;
    }
    if(e.code==='Space'&&v.inWorld){
      e.preventDefault();
      if(!e.repeat){if(attackHeld)suspendUntilDashEnd=true;input.attack=false;intent();action('dash',input.axes());}
      return;
    }
    if(MOVE_KEYS.has(e.code)){e.preventDefault();if(!keys.has(e.code)){intent();keys.add(e.code);changed();}}
    if(e.repeat)return;
    if(SLOT_KEYS[e.code]){e.preventDefault();action('charge',{key:e.code,slot:SLOT_KEYS[e.code]});}
    if(e.code==='KeyR'){e.preventDefault();action('workshop');}
    if(e.code==='KeyF'){intent();action('activate');}
    if(e.code==='KeyM'&&v.inWorld)action('camp');
    if(e.code==='KeyH'||e.code==='Escape')action('help');
    if(e.code==='KeyC')action('reset-camera');
  });
  document.addEventListener('keyup',e=>{if(SLOT_KEYS[e.code]&&!view().tacticalPaused)action('release',{key:e.code});if(keys.delete(e.code)&&MOVE_KEYS.has(e.code))changed();});
  window.addEventListener('blur',()=>action('clear'));
  document.addEventListener('visibilitychange',()=>{if(document.hidden)action('clear');});
  canvas.addEventListener('pointermove',e=>{if(!isTouchPointer(e))input.pointer={x:e.clientX,y:e.clientY};});
  canvas.addEventListener('pointerdown',e=>{
    if(isTouchPointer(e))return;
    const v=view();if(e.button!==0||v.paused||v.tacticalPaused||!v.inWorld)return;
    canvas.focus({preventScroll:true});intent();input.pointer={x:e.clientX,y:e.clientY};attackHeld=true;suspendUntilDashEnd=false;input.attack=true;
    canvas.meleeIntent=true;
    try{action('attack',input.pointer);}finally{delete canvas.meleeIntent;}
  });
  const release=e=>{if(virtualAttackHeld||isTouchPointer(e))return;attackHeld=false;suspendUntilDashEnd=false;input.attack=false;changed();};
  window.addEventListener('pointerup',release);window.addEventListener('pointercancel',release);
  canvas.addEventListener('wheel',e=>{e.preventDefault();action('zoom',e.deltaY);},{passive:false});
  // 教学读取同一份方向键状态，失焦、暂停和交接时随原输入一起清空。
  canvas.readMovementAxes = input.axes;
  return input;
}
