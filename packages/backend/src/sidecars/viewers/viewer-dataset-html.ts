import { safeScriptJson } from "./viewer-citations-html";

export const DATASET_VIEWER_STYLES = `
th.sortable{cursor:pointer;user-select:none}
th.sortable:hover{background:var(--agys-primary-soft,#E8F1EE)}
.ds-flag{display:inline-block;padding:1px 6px;border-radius:5px;font-size:11px;font-weight:600;margin-right:4px;background:#FEF3C7;color:#92400E;white-space:nowrap}
.ds-flag-conflict{background:#FEE2E2;color:#991B1B}
.ds-flag-verified{background:#E8F1EE;color:#2F6655}
.ds-banner{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 12px;margin-bottom:10px;border-radius:10px;background:#FEE2E2;color:#991B1B;border:1px solid #FCA5A5}
.ds-editor{border:1px solid var(--agys-primary,#2F6655);border-radius:12px;padding:12px;margin-bottom:12px;background:var(--canvas-surface,#FFFFFF)}
.ds-editor-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(180px,1fr));gap:8px;margin:8px 0}
.ds-field label{display:block;font-size:11px;color:var(--canvas-muted,#5F6661);margin-bottom:3px}
.ds-field input{width:100%}
.ds-row-actions{display:flex;gap:6px;white-space:nowrap}
`;

const DATASET_SCRIPT_BODY = `
  var DEFAULT_EMPTY='选择当前项目的数据整理记录';
  var FLAG_LABELS={unit_conflict:'单位冲突',pending:'待审',conflict:'存在冲突',verified:'已核验'};
  var root=document.getElementById('app-root');
  var titleEl=document.getElementById('viewer-title');
  var metaEl=document.getElementById('viewer-meta');
  var state=null;
  var searchQuery='';
  var onlyAttention=false;
  var sortBy='';
  var sortDir='asc';
  var editingRowId='';
  var editBaseRevision=0;
  var draft=null;
  var conflictMsg='';
  var shell=null;
  function el(tag,cls,txt){var n=document.createElement(tag);if(cls)n.className=cls;if(txt!==undefined)n.textContent=String(txt);return n;}
  function hasAttentionFlag(row){
    return Array.isArray(row.flags)&&row.flags.some(function(f){return f==='unit_conflict'||f==='pending'||f==='conflict';});
  }
  function flagLabel(f){return FLAG_LABELS[f]||String(f);}
  function colLabel(col){
    return (state&&state.columnLabels&&state.columnLabels[col])||col;
  }
  function parseSortNum(val){
    if(typeof val==='number'&&isFinite(val))return val;
    var s=String(val??'').trim();
    var m=/^[+-]?(?:\\d+\\.?\\d*|\\.\\d+)(?:e[+-]?\\d+)?(?=\\s|$|%|[a-zA-Z\\u4e00-\\u9fa5/])/i.exec(s);
    if(!m)return NaN;
    var n=Number(m[0]);
    return isFinite(n)?n:NaN;
  }
  function compareCells(a,b){
    var na=parseSortNum(a);
    var nb=parseSortNum(b);
    if(!isNaN(na)&&!isNaN(nb))return na-nb;
    return String(a??'').localeCompare(String(b??''),'zh-CN',{numeric:true});
  }
  function getCsrf(){
    if(window.__droneSidecarBridge&&typeof window.__droneSidecarBridge.getCsrfToken==='function'){
      return window.__droneSidecarBridge.getCsrfToken()||CSRF_TOKEN;
    }
    return CSRF_TOKEN;
  }
  function beginEdit(row){
    editingRowId=row.id;
    editBaseRevision=state?state.revision:0;
    draft={};
    var cols=(state&&state.columns)||[];
    cols.forEach(function(c){draft[c]=String((row.values&&row.values[c])??'');});
    renderEditor();
  }
  function cancelEdit(){editingRowId='';editBaseRevision=0;draft=null;renderEditor();}
  function saveRowRevision(row){
    if(!state||!draft)return;
    var remainingFlags=(row.flags||[]).filter(function(f){return f!=='unit_conflict'&&f!=='pending'&&f!=='conflict';});
    var nextVals={};
    (state.columns||[]).forEach(function(col){nextVals[col]=draft[col]??'';});
    var updatedRow={id:row.id,values:nextVals,flags:remainingFlags};
    if(row.evidenceQuote)updatedRow.evidenceQuote=row.evidenceQuote;
    if(row.sourceLink)updatedRow.sourceLink=row.sourceLink;
    if(row.locator)updatedRow.locator=row.locator;
    fetch('/api/mutate',{
      method:'POST',
      credentials:'same-origin',
      headers:{'Content-Type':'application/json','X-Drone-CSRF':getCsrf(),'X-Drone-Instance':INSTANCE_ID},
      body:JSON.stringify({action:'update_run',expectedRevision:editBaseRevision,upsertRows:[updatedRow]})
    }).then(function(r){
      if(r.status===409){
        conflictMsg='数据已被其他操作更新（版本冲突，当前编辑基线为版本 '+editBaseRevision+'），请刷新后重试。';
        renderBanner();
        return null;
      }
      if(!r.ok)throw new Error('HTTP '+r.status);
      return r.json();
    }).then(function(data){
      if(!data)return;
      conflictMsg='';
      cancelEdit();
      refresh();
    }).catch(function(err){
      conflictMsg='保存失败：'+(err&&err.message?err.message:'未知错误');
      renderBanner();
    });
  }
  function ensureShell(){
    if(shell)return shell;
    root.textContent='';
    var bannerHost=el('div');
    var bar=el('div','toolbar');
    var search=el('input');
    search.type='search';
    search.placeholder='搜索列值或证据…';
    search.addEventListener('input',function(){searchQuery=search.value;renderTable();});
    var attnBtn=el('button','','仅看冲突 / 待审');
    attnBtn.type='button';
    attnBtn.addEventListener('click',function(){
      onlyAttention=!onlyAttention;
      attnBtn.className=onlyAttention?'primary':'';
      attnBtn.textContent=onlyAttention?'显示全部行':'仅看冲突 / 待审';
      renderTable();
    });
    var exp=el('button','primary','导出安全 CSV');
    exp.type='button';
    exp.addEventListener('click',function(){
      if(window.__droneSidecarBridge&&typeof window.__droneSidecarBridge.exportCsv==='function'){
        window.__droneSidecarBridge.exportCsv();
      }
    });
    bar.appendChild(search);bar.appendChild(attnBtn);bar.appendChild(exp);
    var editorHost=el('div');
    var tableHost=el('div');
    root.appendChild(bannerHost);
    root.appendChild(bar);
    root.appendChild(editorHost);
    root.appendChild(tableHost);
    shell={bannerHost:bannerHost,editorHost:editorHost,tableHost:tableHost,search:search};
    return shell;
  }
  function renderBanner(){
    if(!shell)return;
    shell.bannerHost.textContent='';
    if(!conflictMsg)return;
    var banner=el('div','ds-banner');
    banner.appendChild(el('span','',conflictMsg));
    var reloadBtn=el('button','','刷新最新数据');
    reloadBtn.type='button';
    reloadBtn.addEventListener('click',function(){
      conflictMsg='';
      refresh(function(){
        if(editingRowId&&state&&draft){
          editBaseRevision=state.revision;
          renderEditor();
        }
      });
    });
    banner.appendChild(reloadBtn);
    shell.bannerHost.appendChild(banner);
  }
  function renderEditor(){
    if(!shell)return;
    shell.editorHost.textContent='';
    if(!editingRowId||!state||!draft)return;
    var targetRow=(state.rows||[]).find(function(r){return r.id===editingRowId;});
    if(!targetRow)return;
    var cols=state.columns||[];
    var editor=el('div','ds-editor');
    var firstVal=cols.length?String((targetRow.values&&targetRow.values[cols[0]])??'').trim():'';
    var rowTitle=firstVal||targetRow.id;
    editor.appendChild(el('strong','','行内修订 · '+rowTitle+'（基线版本 '+editBaseRevision+'）'));
    var subParts=[];
    if(targetRow.locator)subParts.push(String(targetRow.locator));
    if(targetRow.evidenceQuote)subParts.push(String(targetRow.evidenceQuote));
    if(subParts.length){
      var sub=el('div','',subParts.join(' · '));
      sub.style.fontSize='11px';
      sub.style.color='var(--canvas-muted,#5F6661)';
      sub.style.marginTop='4px';
      editor.appendChild(sub);
    }
    var grid=el('div','ds-editor-grid');
    cols.forEach(function(col){
      var wrap=el('div','ds-field');
      wrap.appendChild(el('label','',colLabel(col)));
      var inp=el('input');
      inp.value=String(draft[col]??'');
      inp.addEventListener('input',function(){draft[col]=inp.value;});
      wrap.appendChild(inp);
      grid.appendChild(wrap);
    });
    editor.appendChild(grid);
    var act=el('div','toolbar');
    var saveBtn=el('button','primary','保存修订');
    saveBtn.type='button';
    saveBtn.addEventListener('click',function(){saveRowRevision(targetRow);});
    var cancelBtn=el('button','','取消');
    cancelBtn.type='button';
    cancelBtn.addEventListener('click',cancelEdit);
    act.appendChild(saveBtn);act.appendChild(cancelBtn);
    editor.appendChild(act);
    shell.editorHost.appendChild(editor);
  }
  function renderTable(){
    if(!shell||!state)return;
    shell.tableHost.textContent='';
    var cols=state.columns||[];
    var rows=(state.rows||[]).filter(function(r){
      if(onlyAttention&&!hasAttentionFlag(r))return false;
      if(!searchQuery)return true;
      var q=searchQuery.toLowerCase();
      return cols.some(function(c){return String((r.values&&r.values[c])??'').toLowerCase().includes(q);})||
        String(r.evidenceQuote||'').toLowerCase().includes(q);
    });
    if(sortBy){
      var dir=sortDir==='desc'?-1:1;
      rows=rows.slice().sort(function(a,b){
        return compareCells(a.values&&a.values[sortBy],b.values&&b.values[sortBy])*dir;
      });
    }
    var wrap=el('div','table-wrap');
    var tbl=el('table');
    var thead=el('thead');
    var hr=el('tr');
    cols.forEach(function(col){
      var arrow=sortBy===col?(sortDir==='asc'?' ▲':' ▼'):'';
      var th=el('th','sortable',colLabel(col)+arrow);
      th.addEventListener('click',function(){
        if(sortBy===col){sortDir=sortDir==='asc'?'desc':'asc';}
        else{sortBy=col;sortDir='asc';}
        renderTable();
      });
      hr.appendChild(th);
    });
    hr.appendChild(el('th','','状态'));
    hr.appendChild(el('th','','操作'));
    thead.appendChild(hr);
    tbl.appendChild(thead);
    var tbody=el('tbody');
    rows.forEach(function(row){
      var tr=el('tr');
      cols.forEach(function(col){tr.appendChild(el('td','',row.values[col]??''));});
      var flagTd=el('td');
      (row.flags||[]).forEach(function(f){
        var fCls=f==='unit_conflict'||f==='conflict'?' ds-flag-conflict':(f==='verified'?' ds-flag-verified':'');
        flagTd.appendChild(el('span','ds-flag'+fCls,flagLabel(f)));
      });
      tr.appendChild(flagTd);
      var opTd=el('td');
      var opWrap=el('div','ds-row-actions');
      var editBtn=el('button',hasAttentionFlag(row)?'primary':'','修订');
      editBtn.type='button';
      editBtn.addEventListener('click',function(){beginEdit(row);});
      var sendBtn=el('button','','← 带回讨论');
      sendBtn.type='button';
      sendBtn.addEventListener('click',function(){
        if(!window.__droneSidecarBridge)return;
        var snippet=cols.slice(0,5).map(function(c){return colLabel(c)+'='+String(row.values[c]??'');}).join(', ');
        window.__droneSidecarBridge.sendReview({
          reviewSnippet:snippet,
          locator:row.locator||('row:'+row.id),
          viewId:'dataset',
          recordId:row.id,
          sourceId:row.sourceLink
        });
      });
      opWrap.appendChild(editBtn);opWrap.appendChild(sendBtn);
      opTd.appendChild(opWrap);
      tr.appendChild(opTd);
      tbody.appendChild(tr);
    });
    tbl.appendChild(tbody);
    wrap.appendChild(tbl);
    shell.tableHost.appendChild(wrap);
  }
  function render(){
    if(!state||state.empty){
      shell=null;
      root.textContent='';
      root.appendChild(el('div','empty',(state&&state.emptyPrompt)||DEFAULT_EMPTY));
      return;
    }
    titleEl.textContent=state.title||'数据整理工作台';
    metaEl.textContent='版本 '+state.revision+' · '+state.progress.completed+'/'+state.progress.total;
    ensureShell();
    renderBanner();
    renderTable();
  }
  function refresh(onDone){
    fetch('/api/state',{credentials:'same-origin',headers:{'X-Drone-Instance':INSTANCE_ID}})
      .then(function(r){return r.json();})
      .then(function(st){state=st;render();if(typeof onDone==='function')onDone();})
      .catch(function(){});
  }
  refresh();
  if(typeof EventSource==='function'){
    var es=new EventSource('/api/events');
    es.onmessage=function(){refresh();};
  }
`;

/** Offline same-origin Curated Dataset Viewer client script (persistent toolbar, draft lock, numeric sort, localized UI). */
export function buildDatasetClientScript(instanceId: string, csrfToken?: string): string {
	const csrfInit = csrfToken
		? `if(window.__droneSidecarBridge&&typeof window.__droneSidecarBridge.setCsrfToken==='function'){window.__droneSidecarBridge.setCsrfToken(${safeScriptJson(csrfToken)});}`
		: "";
	return `(function(){\n  'use strict';\n  var INSTANCE_ID=${safeScriptJson(instanceId)};\n  var CSRF_TOKEN=${safeScriptJson(csrfToken ?? "")};\n  ${csrfInit}${DATASET_SCRIPT_BODY}})();`;
}
