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
    const codexButton=document.getElementById('plugins-codex');
    const gridButton=document.getElementById('plugins-grid'), listButton=document.getElementById('plugins-list');
    const sizeControl=document.getElementById('plugins-size'), detail=document.getElementById('plugins-detail-dialog');
    let layout='grid', size='medium';
    try {
      const saved=JSON.parse(localStorage.getItem('omp.plugins.display.v1')||'{}');
      if(['grid','list'].includes(saved.layout))layout=saved.layout;
      if(['small','medium','large'].includes(saved.size))size=saved.size;
    }catch{}
    let active=false, epoch=0, tab='installed', data, busy=false, selection;
    let nativeStatus='', codexStatus='', codexData, codexLoading=false, codexInstalling=false, portableOnly=false, codexRequest=0, previewRequest=0;
    const officialCodexSource=value=>/^(?:https:\/\/github\.com\/)?openai\/plugins(?:\.git)?\/?$/i.test(value.trim());
    const scopeName=value=>value==='project'?'this project':'the selected profile';
    const detailContent=document.getElementById('plugins-detail-content'), detailActions=document.getElementById('plugins-detail-actions');
    function display(){
      list.dataset.layout=layout;list.dataset.size=size;
      gridButton.setAttribute('aria-pressed',String(layout==='grid'));
      listButton.setAttribute('aria-pressed',String(layout==='list'));
      sizeControl.value=size;
      try{localStorage.setItem('omp.plugins.display.v1',JSON.stringify({layout,size}));}catch{}
    }
    // All badges are locally generated, stable per plugin ID, with no remote icon lookups.
    function avatar(row){
      let hue=0;
      for(const ch of row.id||row.name)hue=(Math.imul(hue,31)+ch.codePointAt(0))>>>0;
      const letters=row.name.split(/[-_.\/]+/).filter(Boolean);
      const initials=(letters.length>1?letters[0][0]+letters[1][0]:row.name.slice(0,2)).toUpperCase();
      const badge=el('span',initials,'plugins-avatar plugins-color-'+(hue%8));
      badge.setAttribute('aria-hidden','true');return badge;
    }
    const installedInScope=row=>data?.installed.some(p=>p.id===row.id&&p.scope===scope.value);
    function installButton(row){
      const already=installedInScope(row);
      const btn=el('button',already?'Installed':'Install');btn.type='button';btn.disabled=busy||already;
      btn.setAttribute('aria-label',(already?'Installed: ':'Install ')+row.id);
      btn.addEventListener('click',event=>{
        event.stopPropagation();if(detail.open)detail.close();void mutate('install',{id:row.id,scope:scope.value});
      });
      return btn;
    }
    function openDetails(row,catalog){
      if(!active||!data||busy||detail.open)return;
      const entry=catalog?row:data.marketplaces.flatMap(c=>c.plugins).find(p=>p.id===row.id);
      document.getElementById('plugins-detail-avatar').replaceChildren(avatar(row));
      document.getElementById('plugins-detail-title').textContent=row.name;
      document.getElementById('plugins-detail-subtitle').textContent=[entry?.publisher||row.publisher,entry?.category||row.category,row.version&&'v'+row.version].filter(Boolean).join(' · ');
      detailContent.replaceChildren();
      detailContent.append(el('h3','About this plugin'),el('p',row.description||entry?.description||'No description provided by the catalog.','plugins-detail-description'));
      const tags=entry?.tags||row.tags||[];
      if(tags.length){const chips=el('div',undefined,'plugins-tags');tags.forEach(tag=>chips.append(el('span',tag,'plugins-pill')));detailContent.append(chips);}
      const fields=el('dl',undefined,'plugins-detail-fields');
      const values=[
        ['Publisher',entry?.publisher||row.publisher],['Category',entry?.category||row.category],
        ['Version',row.version],['License',entry?.license||row.license],
        ['Marketplace',entry?.catalog||(!catalog&&row.kind==='marketplace'?row.id.split('@')[1]:'')],
        ['Source',entry?.source||row.source],['Homepage',entry?.homepage||row.homepage],
        ['Scope',catalog?(scope.value==='project'?'This project':'Selected profile'):(row.scope==='project'?'This project':'Selected profile')],
        ['Status',catalog?(installedInScope(row)?'Installed in selected scope':'Available to install'):(row.shadowed?'Shadowed':row.enabled===true?'Enabled':row.enabled===false?'Disabled':'Unknown')],
        ['Source pin',catalog?(row.pinned?'Commit pinned':'Not confirmed commit-pinned'):'']
      ];
      for(const [label,value] of values){if(value){fields.append(el('dt',label),el('dd',value));}}
      detailContent.append(fields);
      detailActions.replaceChildren();
      if(catalog){detailActions.append(el('p','Installation requires your confirmation. Only install sources you trust.','plugins-meta'),installButton(row));}
      else detailActions.append(el('p','Installed via native OMP.','plugins-meta'));
      detail.showModal();
    }
    function notice(text){codexStatus=text;if(tab==='codex')status.textContent=text;}
    async function browseCodex(force=false){
      if(!active||codexInstalling)return;
      tab='codex';render();
      if(!force&&(codexData||codexLoading))return;
      const seq=++codexRequest, selectionKey=key();
      codexLoading=true;codexData=undefined;
      notice('Reading the OpenAI Codex catalog…');render();
      let result;
      try{result=await api.pluginsCodexCatalog({profile:getProfile()});}catch{}
      if(!active||seq!==codexRequest||key()!==selectionKey)return;
      codexLoading=false;
      if(result?.status==='ready'&&Array.isArray(result.plugins)){
        codexData=result;
        notice(result.plugins.length+' Codex '+(result.plugins.length===1?'plugin':'plugins')+' · OpenAI catalog');
      }else notice(result?.message||'Could not read the OpenAI catalog. Check your connection and refresh.');
      render();
    }
    function renderCodex(){
      const intro=el('section',undefined,'plugins-codex-intro');
      const heading=el('div');heading.append(el('h2','OpenAI plugins'),el('span','Codex catalog','plugins-origin'));
      intro.append(heading,el('p','Browse the pinned OpenAI catalog. Add reviewed skills or an independent vendor connection to OMP. Each preview shows what stays in Codex.'));
      list.append(intro);
      if(!codexData){
        list.append(el('div',codexLoading?'Loading catalog…':'Catalog unavailable. Use Refresh to retry.','plugins-empty'));return;
      }
      const sourceRows=codexData.plugins, hasCompatibility=sourceRows.length>0&&sourceRows.every(row=>typeof row.supported==='boolean');
      if(hasCompatibility){
        const filter=el('label',undefined,'plugins-codex-filter'), toggle=el('input');
        toggle.type='checkbox';toggle.checked=portableOnly;
        filter.append(toggle,el('span','OMP adapters only ('+sourceRows.filter(row=>row.supported).length+')'));intro.append(filter);
        toggle.addEventListener('change',()=>{portableOnly=toggle.checked;render();list.querySelector('.plugins-codex-filter input')?.focus();});
      }
      const query=search.value.trim().toLowerCase();
      const rows=sourceRows.filter(row=>(!hasCompatibility||!portableOnly||row.supported)&&
        [row.name,row.id,row.category,row.description].some(v=>(v||'').toLowerCase().includes(query)));
      if(hasCompatibility)rows.sort((a,b)=>Number(b.supported)-Number(a.supported));
      if(!rows.length){list.append(el('div',query||portableOnly?'No Codex plugins match these filters.':'This catalog contains no plugins.','plugins-empty'));return;}
      const cards=el('div',undefined,'plugins-cards');
      for(const row of rows){
        const item=el('article',undefined,'plugins-card');
        const body=el('div',undefined,'plugins-card-body'), title=el('h3');
        const name=el('button',row.name,'plugins-card-title');name.type='button';
        name.setAttribute('aria-label','Preview compatibility for '+row.name);title.append(name);
        const category=el('p',row.category||'Codex plugin','plugins-category');
        body.append(title,category);
        if(hasCompatibility)body.append(el('p',row.compatibility||(row.supported?'Portable candidate':'Not adapted'),'plugins-meta'));
        if(row.description)body.append(el('p',row.description,'plugins-description'));
        const actions=el('div',undefined,'plugins-card-actions'), preview=el('button','Preview');preview.type='button';
        preview.setAttribute('aria-label','Preview '+row.name);actions.append(preview);
        item.append(avatar(row),body,actions);item.addEventListener('click',()=>void previewCodex(row));cards.append(item);
      }
      list.append(cards);
    }
    function fileList(label,values){
      const section=el('section',undefined,'plugins-contents');section.append(el('h3',label));
      const ul=el('ul');for(const value of values)ul.append(el('li',value));section.append(ul);return section;
    }
    async function previewCodex(row){
      if(!active||tab!=='codex'||!codexData||detail.open||codexInstalling)return;
      const seq=++previewRequest,selectionKey=key(),chosenScope=scope.value;
      const currentPreview=()=>active&&tab==='codex'&&seq===previewRequest&&key()===selectionKey&&chosenScope===scope.value&&detail.open;
      document.getElementById('plugins-detail-avatar').replaceChildren(avatar(row));
      document.getElementById('plugins-detail-title').textContent=row.name;
      document.getElementById('plugins-detail-subtitle').textContent='OpenAI Codex catalog · Compatibility preview';
      const progress=el('p','Inspecting the plugin manifest and files…','plugins-meta');
      progress.setAttribute('role','status');detailContent.replaceChildren(progress);detailActions.replaceChildren();detail.showModal();
      let result;
      try{result=await api.pluginsCodexPreview({profile:getProfile(),id:row.id,scope:chosenScope});}catch{}
      if(!currentPreview())return;
      if(result?.status!=='ready'||result.id!==row.id||result.scope!==chosenScope||
        !Array.isArray(result.files)||!Array.isArray(result.excluded)||!result.revision||result.revision!==codexData?.revision){
        progress.textContent=result?.message||'Could not verify this catalog revision. Close the preview and refresh before retrying.';return;
      }
      const portable=result.portable===true&&result.files.length>0, mcp=result.kind==='public-mcp'&&!!result.endpoint;
      const outcome=el('section',undefined,'plugins-compatibility');
      outcome.dataset.portable=String(portable||mcp);outcome.setAttribute('role','status');
      outcome.append(el('strong',mcp?'Vendor connection available':portable?'Portable skills available':'Not available in OMP'),
        el('p',result.reason||(portable?'Only the listed files will be adapted for OMP.':'This plugin does not offer compatible portable skills.')));
      detailContent.replaceChildren(outcome);
      if(mcp){
        detailContent.append(el('p',result.authNote),el('p','This saves a disabled HTTP MCP definition only. To connect later, start a new OMP session, use /mcp enable codex-'+result.id+':vendor and review the vendor’s authorization. OMP controls tool permissions. No login or live service check happens here.','plugins-meta'));
      }
      if(result.files.length)detailContent.append(fileList('Portable files',result.files));
      if(result.excluded.length)detailContent.append(fileList('Not imported',result.excluded));
      detailContent.append(el('p','Codex apps, connectors and authentication are not brought into OMP. A skill may still need tools that OMP does not provide.','plugins-meta'));
      const fields=el('dl',undefined,'plugins-detail-fields');
      for(const [label,value] of [['Source',result.sourceUrl||'github.com/openai/plugins'],...(mcp?[['Server',result.endpoint]]:[]),...(result.docs?[['Vendor setup guide',result.docs]]:[]),['Revision',result.revision],['Install to',scopeName(chosenScope)]]){
        fields.append(el('dt',label),el('dd',value));
      }
      detailContent.append(fields);
      if(!portable&&!mcp){detailActions.append(el('p','Nothing will be installed.','plugins-meta'));return;}
      if(data?.installed.some(p=>p.id==='codex-'+row.id+'@openai-portable'&&p.scope===chosenScope)){
        detailActions.append(el('p','Already listed by OMP in '+scopeName(chosenScope)+'. Desktop does not replace previously installed versions. To adopt a revised subset, review and uninstall the old adapter in OMP first.','plugins-meta'));return;
      }
      const install=el('button',mcp?'Review connection…':'Review installation…','primary');install.type='button';
      detailActions.append(el('p',mcp?'You’ll confirm the exact endpoint and scope in a separate window.':'Install only if you trust these instructions. You’ll confirm in a separate window.','plugins-meta'),install);
      install.addEventListener('click',async()=>{
        if(!currentPreview()||codexInstalling)return;
        codexInstalling=true;install.disabled=true;detail.close();
        notice('Awaiting installation confirmation…');render();
        let saved;
        try{saved=await api.pluginsCodexInstall({profile:getProfile(),id:row.id,scope:chosenScope,revision:result.revision});}catch{}
        if(!active||seq!==previewRequest||key()!==selectionKey)return;
        codexInstalling=false;
        if(saved?.status==='ready'||saved?.status==='saved'){
          tab='installed';await load(mcp?'Disabled vendor connection added in '+scopeName(chosenScope)+'. No account was connected.':'Portable skills installed in '+scopeName(chosenScope)+'. Start a new session to load them.');
        }else{
          notice(saved?.status==='cancelled'?'Cancelled. Nothing was installed.':saved?.status==='incompatible'?'No change: this adapter requires verified disabled-server support in OMP 19.6.1 and no prior force-enable for the same server.':saved?.message||'Installation was not confirmed. Refresh before retrying.');
          render();
        }
      });
    }
    gridButton.addEventListener('click',()=>{layout='grid';display();});
    listButton.addEventListener('click',()=>{layout='list';display();});
    sizeControl.addEventListener('change',()=>{size=sizeControl.value;display();});
    document.getElementById('plugins-detail-close').addEventListener('click',()=>detail.close());
    display();
    const key=()=>JSON.stringify([getProfile(),getScope()]);
    const current=(request,keyAtStart)=>active && request===epoch && keyAtStart===key();
    function setStatus(text){nativeStatus=text;if(tab!=='codex')status.textContent=text;}
    function render(){
      list.replaceChildren();
      installed.setAttribute('aria-pressed',String(tab==='installed'));
      discover.setAttribute('aria-pressed',String(tab==='discover'));
      codexButton.setAttribute('aria-pressed',String(tab==='codex'));
      scope.hidden=tab==='installed';scope.disabled=codexInstalling;
      installed.disabled=discover.disabled=codexButton.disabled=codexInstalling;
      refresh.disabled=tab==='codex'?codexLoading||codexInstalling:busy; add.disabled=busy||codexInstalling;
      status.textContent=tab==='codex'?codexStatus:nativeStatus;
      if(tab==='codex'){renderCodex();return;}
      if(!data){ list.append(el('div',busy?'Reading installed OMP…':'No inventory loaded.','plugins-empty')); return; }
      const q=search.value.trim().toLowerCase();
      const matches=row=>[row.name,row.id,row.description,row.source,row.category,row.publisher,...(row.tags||[])].some(s=>String(s||'').toLowerCase().includes(q));
      function card(row, catalog){
        const item=el('article',undefined,'plugins-card');
        const badge=avatar(row);
        item.append(badge);
        const body=el('div',undefined,'plugins-card-body');
        const h=el('h3');const name=el('button',row.name,'plugins-card-title');name.type='button';
        name.setAttribute('aria-label','View details for '+row.name);h.append(name);body.append(h);
        name.addEventListener('click',event=>{event.stopPropagation();openDetails(row,catalog);});
        item.addEventListener('click',()=>openDetails(row,catalog));
        body.append(el('p',[row.version ? 'v'+row.version : null,catalog ? row.catalog : row.scope==='project' ? 'This project' : 'Selected profile',row.kind==='package'?'Package / link':null].filter(Boolean).join(' · '),'plugins-meta'));
        if(row.category||row.publisher)body.append(el('p',[row.category,row.publisher].filter(Boolean).join(' · '),'plugins-category'));
        if(row.description)body.append(el('p',row.description,'plugins-description'));
        body.append(el('p',row.source,'plugins-source-label'));
        item.append(body);
        const actions=el('div',undefined,'plugins-card-actions');
        if(catalog){
          actions.append(installButton(row));
        }else actions.append(el('span',row.shadowed?'Shadowed':row.enabled===true?'Enabled':row.enabled===false?'Disabled':'Status unknown','plugins-pill'));
        item.append(actions); return item;
      }
      if(tab==='installed'){
        const rows=data.installed.filter(matches);
        if(!rows.length)list.append(el('div',q?'No installed plugins match your search.':'No installed plugins in the selected OMP profile and project. Discover plugins from a configured marketplace.','plugins-empty'));
        const cards=el('div',undefined,'plugins-cards');rows.forEach(row=>cards.append(card(row,false)));list.append(cards);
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
          const cards=el('div',undefined,'plugins-cards');rows.forEach(row=>{cards.append(card(row,true));total++;});section.append(cards);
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
      active=false;epoch++;codexRequest++;previewRequest++;busy=false;codexLoading=false;codexInstalling=false;data=undefined;codexData=undefined;selection=undefined;tab=tab==='codex'?'discover':tab;
      view.hidden=true;nav.removeAttribute('aria-current');
      document.body.classList.remove('plugins-active');
      if(dialog.open)dialog.close();
      if(detail.open)detail.close();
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
    codexButton.addEventListener('click',()=>void browseCodex());
    refresh.addEventListener('click',()=>{if(tab==='codex')void browseCodex(true);else if(!busy)void load();});
    add.addEventListener('click',()=>{if(busy)return;source.value='';dialog.returnValue='';dialog.showModal();});
    document.getElementById('plugins-add-codex').addEventListener('click',()=>dialog.close('codex'));
    dialog.querySelector('button[value=cancel]').addEventListener('click',()=>dialog.close('cancel'));
    dialog.addEventListener('close',()=>{
      if(!active)return;
      if(dialog.returnValue==='codex'||(dialog.returnValue==='add'&&officialCodexSource(source.value))){void browseCodex();return;}
      if(dialog.returnValue==='add' && source.value.trim()){tab='discover';void mutate('add',{source:source.value.trim()});}
    });
    return {close,isActive:()=>active,scopeChanged:()=>{if(active&&selection!==key())close();}};
  };
})();
