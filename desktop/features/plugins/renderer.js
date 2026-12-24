(function(){
  'use strict';
  const el=(tag,text,cls)=>{
    const node=document.createElement(tag);
    if(text!==undefined) node.textContent=text;
    if(cls) node.className=cls;
    return node;
  };
  window.createPluginsExplorer=({api,getProfile,getScope,onOpen,onClose})=>{
    const view=document.getElementById('plugins-view'), nav=document.getElementById('plugins-nav');
    const list=document.getElementById('plugins-results'), search=document.getElementById('plugins-search');
    const status=document.getElementById('plugins-status'), installed=document.getElementById('plugins-installed');
    const discover=document.getElementById('plugins-discover'), refresh=document.getElementById('plugins-refresh');
    const add=document.getElementById('plugins-add'), dialog=document.getElementById('plugins-add-dialog');
    const source=document.getElementById('plugins-source'), scope=document.getElementById('plugins-scope');
    let active=false, epoch=0, tab='installed', data, busy=false, selection;
    const key=()=>JSON.stringify([getProfile(),getScope()]);
    const current=(request,keyAtStart)=>active && request===epoch && keyAtStart===key();
    function setStatus(text){ status.textContent=text; }
    function render(){
      list.replaceChildren();
      installed.setAttribute('aria-pressed',String(tab==='installed'));
      discover.setAttribute('aria-pressed',String(tab==='discover'));
      scope.hidden=tab!=='discover';
      refresh.disabled=busy; add.disabled=busy;
      if(!data){ list.append(el('div',busy?'Reading installed OMP…':'No inventory loaded.','plugins-empty')); return; }
      const q=search.value.trim().toLowerCase();
      const matches=row=>[row.name,row.id,row.description,row.source,row.category].some(s=>String(s||'').toLowerCase().includes(q));
      function card(row, catalog){
        const item=el('article',undefined,'plugins-card');
        const badge=el('span',row.name.slice(0,1).toUpperCase(),'plugins-avatar'); badge.setAttribute('aria-hidden','true');
        item.append(badge);
        const body=el('div',undefined,'plugins-card-body');
        const h=el('h3',row.name); body.append(h);
        body.append(el('p',[row.version ? 'v'+row.version : null,catalog ? row.catalog : row.scope==='project' ? 'This project' : 'Selected profile',row.kind==='package'?'Package / link':null].filter(Boolean).join(' · '),'plugins-meta'));
        if(row.description)body.append(el('p',row.description,'plugins-description'));
        body.append(el('p',row.source,'plugins-source-label'));
        item.append(body);
        const actions=el('div',undefined,'plugins-card-actions');
        if(catalog){
          const already=data.installed.some(p=>p.id===row.id&&p.scope===scope.value);
          const btn=el('button',already?'Installed':'Install'); btn.type='button'; btn.disabled=busy||already;
          btn.setAttribute('aria-label',(already?'Installed: ':'Install ')+row.id);
          btn.addEventListener('click',()=>mutate('install',{id:row.id,scope:scope.value}));
          actions.append(btn);
        }else actions.append(el('span',row.shadowed?'Shadowed':row.enabled===true?'Enabled':row.enabled===false?'Disabled':'Status unknown','plugins-pill'));
        item.append(actions); return item;
      }
      if(tab==='installed'){
        const rows=data.installed.filter(matches);
        if(!rows.length)list.append(el('div',q?'No installed plugins match your search.':'No installed plugins in the selected OMP profile and project. Discover plugins from a configured marketplace.','plugins-empty'));
        rows.forEach(row=>list.append(card(row,false)));
      } else {
        if(!data.marketplaces.length) list.append(el('div','No marketplaces configured. Add a catalog you trust to explore its plugins. OMP does not subscribe to a marketplace by default.','plugins-empty'));
        let total=0;
        for(const catalog of data.marketplaces){
          const rows=catalog.plugins.filter(matches);
          if(q&&!rows.length&&!catalog.unavailable)continue;
          const section=el('section',undefined,'plugins-catalog');
          section.append(el('h3',catalog.name),el('p',catalog.source,'plugins-meta'));
          if(catalog.unavailable) section.append(el('p','Catalog could not be read. Refresh it using OMP before browsing.','plugins-empty'));
          if(!catalog.unavailable&&!rows.length)section.append(el('p','This catalog has no matching plugins.','plugins-empty'));
          rows.forEach(row=>{section.append(card(row,true));total++;});
          if(catalog.truncated)section.append(el('p','Only the first 500 entries are available here.','plugins-meta'));
          list.append(section);
        }
        if(q&&!total&&data.marketplaces.length&&!list.children.length)
          list.append(el('div','No marketplace plugins match your search.','plugins-empty'));
      }
    }
    async function load(message){
      const request=++epoch, keyAtStart=key(); selection=keyAtStart;
      busy=true; data=undefined; setStatus('Reading native OMP inventory…'); render();
      let result;
      try{result=await api.pluginsInventory({profile:getProfile()});}catch{}
      if(!current(request,keyAtStart))return;
      busy=false;
      if(result?.status==='ready'){
        data=result;
        setStatus(message||[result.installed.length+' installed',result.marketplaces.length+' configured '+(result.marketplaces.length===1?'marketplace':'marketplaces'),result.truncated?'inventory truncated':''].filter(Boolean).join(' · '));
      } else setStatus('Could not read the native OMP inventory. Check the selected workspace/profile and refresh.');
      render();
    }
    async function mutate(action,payload){
      if(busy||!active)return;
      const request=++epoch, keyAtStart=key();
      busy=true; setStatus(action==='add'?'Review catalog registration in the confirmation window.':'Review installation in the confirmation window.'); render();
      let result;
      try{ result=action==='add'?await api.pluginsAdd({profile:getProfile(),source:payload.source}):await api.pluginsInstall({profile:getProfile(),id:payload.id,scope:payload.scope}); }catch{}
      if(!current(request,keyAtStart))return;
      busy=false;
      if(result?.status==='cancelled'){setStatus('Cancelled. Nothing was changed.');render();return;}
      const message=result?.status==='saved'?(action==='add'?'Catalog added.':'Installed. Existing chats have not been reloaded; restart or start a new session to load it.') :
        result?.status==='stale'?'Catalog or profile changed. Refreshed inventory; review before trying again.':
        result?.status==='invalid'?'The selected source or scope is invalid.':
        'OMP did not confirm completion. Refreshed inventory; inspect it before retrying.';
      await load(message);
    }
    function close(){
      if(!active)return;
      active=false;epoch++;busy=false;data=undefined;selection=undefined;
      view.hidden=true;nav.removeAttribute('aria-current');
      document.body.classList.remove('plugins-active');
      if(dialog.open)dialog.close();
      onClose?.();
    }
    async function open(){
      if(active){close();return;}
      await onOpen?.();
      active=true;view.hidden=false;nav.setAttribute('aria-current','page');
      document.body.classList.add('plugins-active');
      search.focus();void load();
    }
    nav.addEventListener('click',()=>void open());
    document.getElementById('plugins-close').addEventListener('click',()=>{close();nav.focus();});
    installed.addEventListener('click',()=>{tab='installed';render();});
    discover.addEventListener('click',()=>{tab='discover';render();});
    search.addEventListener('input',render);scope.addEventListener('change',render);
    refresh.addEventListener('click',()=>{if(!busy)void load();});
    add.addEventListener('click',()=>{if(busy)return;source.value='';dialog.returnValue='';dialog.showModal();});
    dialog.addEventListener('close',()=>{
      if(dialog.returnValue==='add' && source.value.trim()){tab='discover';void mutate('add',{source:source.value.trim()});}
    });
    return {close,isActive:()=>active,scopeChanged:()=>{if(active&&selection!==key())close();}};
  };
})();
