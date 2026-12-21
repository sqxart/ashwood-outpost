const pools=new WeakMap();
// Reposition existing labels without recreating nodes on every animation frame.
export function syncLabels(host,items){
  let nodes=pools.get(host);if(!nodes){nodes=[];pools.set(host,nodes);}
  while(nodes.length>items.length)nodes.pop().remove();
  items.forEach((item,i)=>{
    let node=nodes[i];if(!node){node=document.createElement('span');nodes.push(node);host.append(node);}
    if(node.textContent!==item.text)node.textContent=item.text;
    node.style.setProperty('--lx',item.x+'px');node.style.setProperty('--ly',item.y+'px');
    if(item.css)node.style.setProperty('--floor',item.css);
  });
}
