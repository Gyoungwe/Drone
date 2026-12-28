import { safeScriptJson } from "./viewer-citations-html";

export const DATASET_VIEWER_STYLES = `
th.sortable{cursor:pointer;user-select:none}
th.sortable:hover{background:var(--agys-primary-soft,#E8F1EE)}
.ds-flag{display:inline-block;padding:1px 6px;border-radius:5px;font-size:11px;font-weight:600;margin-right:4px;background:#FEF3C7;color:#92400E}
.ds-flag-conflict{background:#FEE2E2;color:#991B1B}
.ds-banner{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 12px;margin-bottom:10px;border-radius:10px;background:#FEE2E2;color:#991B1B;border:1px solid #FCA5A5}
.ds-editor{border:1px solid var(--agys-primary,#2F6655);border-radius:12px;padding:12px;margin-bottom:12px;background:var(--canvas-surface,#FFFFFF)}
.ds-editor-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(180px,1fr));gap:8px;margin:8px 0}
.ds-field label{display:block;font-size:11px;color:var(--canvas-muted,#5F6661);margin-bottom:3px}
.ds-field input{width:100%}
.ds-row-actions{display:flex;gap:6px;white-space:nowrap}
`;

const DATASET_SCRIPT_BODY = `
  var DEFAULT_EMPTY='选择当前项目的数据整理记录';
  var root=document.getElementById('app-root');
  var titleEl=document.getElementById('viewer-title');
  var metaEl=document.getElementById('viewer-meta');
  var state=null;
  var searchQuery='';
  var onlyAttention=false;
  var sortBy='';
  var sortDir='asc';
  var editingRowId='';
  var conflictMsg='';
  function el(tag,cls,txt){var n=document.createElement(tag);if(cls)n.className=cls;if(txt!==undefined)n.textContent=String(txt);return n;}
  function hasAttentionFlag(row){
    return Array.isArray(row.flags)&&row.flags.some(function(f){return f==='unit_conflict'||f==='pending';});
  }
  function getCsrf(){
    if(window.__droneSidecarBridge&&typeof window.__droneSidecarBridge.getCsrfToken==='function'){
      return window.__droneSidecarBridge.getCsrfToken()||CSRF_TOKEN;
    }
    return CSRF_TOKEN;
  }
  function saveRowRevision(row,nextValues){
    if(!state)return;
    var remainingFlags=(row.flags||[]).filter(function(f){return f!=='unit_conflict'&&f!=='pending';});
    var updatedRow={id:row.id,values:nextValues,flags:remainingFlags};
    if(row.evidenceQuote)updatedRow.evidenceQuote=row.evidenceQuote;
    if(row.sourceLink)updatedRow.sourceLink=row.sourceLink;
    if(row.locator)updatedRow.locator=row.locator;
    fetch('/api/mutate',{
      method:'POST',
      credentials:'same-origin',
      headers:{'Content-Type':'application/json','X-Drone-CSRF':getCsrf(),'X-Drone-Instance':INSTANCE_ID},
      body:JSON.stringify({action:'update_run',expectedRevision:state.revision,upsertRows:[updatedRow]})
    }).then(function(r){
      if(r.status===409){
        conflictMsg='数据已被其他操作更新（版本冲突），请点击刷新后再提交修订。';
        render();
        return null;
      }
      if(!r.ok)throw new Error('HTTP '+r.status);
      return r.json();
    }).then(function(data){
      if(!data)return;
      conflictMsg='';
      editingRowId='';
      refresh();
    }).catch(function(err){
      conflictMsg='保存失败：'+(err&&err.message?err.message:'未知错误');
      render();
    });
  }
  function render(){
    if(!state||state.empty){
      root.textContent='';
      root.appendChild(el('div','empty',(state&&state.emptyPrompt)||DEFAULT_EMPTY));
      return;
    }
    titleEl.textContent=state.title||'Curated Dataset Viewer';
    metaEl.textContent='Rev '+state.revision+' · '+state.progress.completed+'/'+state.progress.total;
    root.textContent='';
    if(conflictMsg){
      var banner=el('div','ds-banner');
      banner.appendChild(el('span','',conflictMsg));
      var reloadBtn=el('button','','刷新最新数据');
      reloadBtn.type='button';
      reloadBtn.addEventListener('click',function(){conflictMsg='';editingRowId='';refresh();});
      banner.appendChild(reloadBtn);
      root.appendChild(banner);
    }
    var bar=el('div','toolbar');
    var search=el('input');
    search.type='search';
    search.placeholder='搜索列值或证据…';
    search.value=searchQuery;
    search.addEventListener('input',function(){searchQuery=search.value;render();});
    var attnBtn=el('button',onlyAttention?'primary':'',onlyAttention?'显示全部行':'仅看冲突 / 待审');
    attnBtn.type='button';
    attnBtn.addEventListener('click',function(){onlyAttention=!onlyAttention;render();});
    var exp=el('button','primary','导出安全 CSV');
    exp.type='button';
    exp.addEventListener('click',function(){
      if(window.__droneSidecarBridge&&typeof window.__droneSidecarBridge.exportCsv==='function'){
        window.__droneSidecarBridge.exportCsv();
      }
    });
    bar.appendChild(search);bar.appendChild(attnBtn);bar.appendChild(exp);
    root.appendChild(bar);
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
        return String((a.values&&a.values[sortBy])??'').localeCompare(String((b.values&&b.values[sortBy])??''))*dir;
      });
    }
    if(editingRowId){
      var targetRow=(state.rows||[]).find(function(r){return r.id===editingRowId;});
      if(targetRow){
        var editor=el('div','ds-editor');
        editor.appendChild(el('strong','','行内修订 · '+targetRow.id+'（Rev '+state.revision+'）'));
        var grid=el('div','ds-editor-grid');
        var inputs={};
        cols.forEach(function(col){
          var wrap=el('div','ds-field');
          wrap.appendChild(el('label','',col));
          var inp=el('input');
          inp.value=String((targetRow.values&&targetRow.values[col])??'');
          inputs[col]=inp;
          wrap.appendChild(inp);
          grid.appendChild(wrap);
        });
        editor.appendChild(grid);
        var act=el('div','toolbar');
        var saveBtn=el('button','primary','保存修订');
        saveBtn.type='button';
        saveBtn.addEventListener('click',function(){
          var nextVals={};
          cols.forEach(function(col){nextVals[col]=inputs[col].value;});
          saveRowRevision(targetRow,nextVals);
        });
        var cancelBtn=el('button','','取消');
        cancelBtn.type='button';
        cancelBtn.addEventListener('click',function(){editingRowId='';render();});
        act.appendChild(saveBtn);act.appendChild(cancelBtn);
        editor.appendChild(act);
        root.appendChild(editor);
      }
    }
    var wrap=el('div','table-wrap');
    var tbl=el('table');
    var thead=el('thead');
    var hr=el('tr');
    cols.forEach(function(col){
      var arrow=sortBy===col?(sortDir==='asc'?' ▲':' ▼'):'';
      var th=el('th','sortable',col+arrow);
      th.addEventListener('click',function(){
        if(sortBy===col){sortDir=sortDir==='asc'?'desc':'asc';}
        else{sortBy=col;sortDir='asc';}
        render();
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
        flagTd.appendChild(el('span','ds-flag'+(f==='unit_conflict'?' ds-flag-conflict':''),f));
      });
      tr.appendChild(flagTd);
      var opTd=el('td');
      var opWrap=el('div','ds-row-actions');
      var editBtn=el('button',hasAttentionFlag(row)?'primary':'','修订');
      editBtn.type='button';
      editBtn.addEventListener('click',function(){editingRowId=row.id;render();});
      var sendBtn=el('button','','← 带回讨论');
      sendBtn.type='button';
      sendBtn.addEventListener('click',function(){
        if(!window.__droneSidecarBridge)return;
        var snippet=cols.slice(0,5).map(function(c){return c+'='+String(row.values[c]??'');}).join(', ');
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
    root.appendChild(wrap);
  }
  function refresh(){
    fetch('/api/state',{credentials:'same-origin',headers:{'X-Drone-Instance':INSTANCE_ID}})
      .then(function(r){return r.json();})
      .then(function(st){state=st;render();})
      .catch(function(){});
  }
  refresh();
  if(typeof EventSource==='function'){
    var es=new EventSource('/api/events');
    es.onmessage=function(){refresh();};
  }
`;

/** Offline same-origin Curated Dataset Viewer client script (search, sort, inline revision, CSV export). */
export function buildDatasetClientScript(instanceId: string, csrfToken?: string): string {
	const csrfInit = csrfToken
		? `if(window.__droneSidecarBridge&&typeof window.__droneSidecarBridge.setCsrfToken==='function'){window.__droneSidecarBridge.setCsrfToken(${safeScriptJson(csrfToken)});}`
		: "";
	return `(function(){\n  'use strict';\n  var INSTANCE_ID=${safeScriptJson(instanceId)};\n  var CSRF_TOKEN=${safeScriptJson(csrfToken ?? "")};\n  ${csrfInit}${DATASET_SCRIPT_BODY}})();`;
}
