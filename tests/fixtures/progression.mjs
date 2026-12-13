// Layout/economy fixtures satisfy teaching through the production actions.
// They exclude combat difficulty; browser acceptance covers real fighting.
export function unlockWorlds(game){game.profile.change('fixture','T5 cleared for independent test',p=>{p.trials.T5={cleared:true,clears:1};});}
export function prepareTeaching(game){
  for(const e of game.runtime.enemies)e.x+=1000;
  if(game.runtime.mission?.id==='T1')game.researchSubmitted();
  if(game.runtime.mission?.id==='T3'&&!game.runtime.mission.progress?.overcharge){
    const skill={id:'fixture-overcharge',name:'教学验收',description:'原地火焰爆发',manaCost:8,cooldown:3,duration:.1,spaceVersion:2,source:"function step(v,e,m){return {ops:e.type==='cast'?[{type:'burst',x:v.hero.x,y:v.hero.y,radius:.3,damage:1}]:[],memory:m}}"};
    game.recordSkill(skill);game.equip(skill.id,'q');const p=game.runtime.player;game.cast('q',{x:p.x,y:p.y,z:p.z},{overcharged:true});
  }
}
