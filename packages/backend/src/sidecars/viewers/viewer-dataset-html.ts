import { safeScriptJson } from "./viewer-citations-html";
import { DATASET_UI_EXTRA_STYLES, DATASET_UI_HELPERS_JS } from "./viewer-dataset-ui";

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
${DATASET_UI_EXTRA_STYLES}`;

const DATASET_SCRIPT_BODY = `
  var DEFAULT_EMPTY='选择当前项目的数据整理记录';
  var FLAG_LABELS={unit_conflict:'单位冲突',pending:'待审',conflict:'存在冲突',verified:'已核验'};
  var root=document.getElementById('app-root');
  var titleEl=document.getElementById('viewer-title');
  var metaEl=document.getElementById('viewer-meta');
  var state=null,activeTab='table',searchQuery='',onlyAttention=false;
  var sortSpecs=[],hiddenCols=Object.create(null),colOrder=[],filterCol='',filterMode='text',filterVal='',filterMin='',filterMax='';
  var pageSize=50,currentPage=1,showColMgr=false;
  var editingRowId='',editBaseRevision=0,draft=null,conflictMsg='',shell=null,provState=null,provMode='pdf';
  function el(tag,cls,txt){var n=document.createElement(tag);if(cls)n.className=cls;if(txt!==undefined)n.textContent=String(txt);return n;}
  function hasAttentionFlag(row){
    return Array.isArray(row.flags)&&row.flags.some(function(f){return f==='unit_conflict'||f==='pending'||f==='conflict';});
  }
  function flagLabel(f){return FLAG_LABELS[f]||String(f);}
  function colLabel(col){return (state&&state.columnLabels&&state.columnLabels[col])||col;}
  function parseSortNum(val){
    if(typeof val==='number'&&isFinite(val))return val;
    var s=String(val??'').trim();
    var m=/^[+-]?(?:\\d+\\.?\\d*|\\.\\d+)(?:e[+-]?\\d+)?(?=\\s|$|%|[a-zA-Z\\u4e00-\\u9fa5/])/i.exec(s);
    if(!m)return NaN;
    var n=Number(m[0]);
    return isFinite(n)?n:NaN;
  }
  function compareCells(a,b){
    var na=parseSortNum(a),nb=parseSortNum(b);
    if(!isNaN(na)&&!isNaN(nb))return na-nb;
    return String(a??'').localeCompare(String(b??''),'zh-CN',{numeric:true});
  }
  function getCsrf(){
    if(window.__droneSidecarBridge&&typeof window.__droneSidecarBridge.getCsrfToken==='function'){
      return window.__droneSidecarBridge.getCsrfToken()||CSRF_TOKEN;
    }
    return CSRF_TOKEN;
  }
  function openProvenance(rowId,field){
    provMode='pdf';
    dsMutate({action:'inspect_provenance',rowId:rowId,field:field}).then(function(res){
      if(res&&res.ok&&res.data){provState=res.data;if(shell)renderProvenanceModal(shell.provHost);}
    }).catch(function(){});
  }
  function getOrderedVisibleCols(){
    var base=(state&&state.columns)||[];
    var ordered=colOrder.length?colOrder.filter(function(c){return base.includes(c);}).concat(base.filter(function(c){return !colOrder.includes(c);})):base.slice();
    return ordered.filter(function(c){return !hiddenCols[c];});
  }
  function beginEdit(row){
    editingRowId=row.id;editBaseRevision=state?state.revision:0;draft={};
    ((state&&state.columns)||[]).forEach(function(c){draft[c]=String((row.values&&row.values[c])??'');});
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
      method:'POST',credentials:'same-origin',
      headers:{'Content-Type':'application/json','X-Drone-CSRF':getCsrf(),'X-Drone-Instance':INSTANCE_ID},
      body:JSON.stringify({action:'update_run',expectedRevision:editBaseRevision,upsertRows:[updatedRow]})
    }).then(function(r){
      if(r.status===409){conflictMsg='数据已被其他操作更新（版本冲突，基线版本 '+editBaseRevision+'），请刷新后重试。';renderBanner();return null;}
      if(!r.ok)throw new Error('HTTP '+r.status);
      return r.json();
    }).then(function(data){if(!data)return;conflictMsg='';cancelEdit();refresh();})
      .catch(function(err){conflictMsg='保存失败：'+(err&&err.message?err.message:'未知错误');renderBanner();});
  }
  function ensureShell(){
    if(shell)return shell;
    root.textContent='';
    var tablist=el('div','ds-tabs');tablist.setAttribute('role','tablist');tablist.setAttribute('aria-label','Dataset Views');
    var tabBtns=[];
    [['table','数据表 · Data Table'],['pipeline','管线进度 · Pipeline'],['papers','论文清单 · Papers']].forEach(function(pair){
      var b=el('button','ds-tab',pair[1]);b.type='button';b.setAttribute('role','tab');b.dataset.tab=pair[0];
      b.addEventListener('click',function(){activeTab=pair[0];render();});
      tablist.appendChild(b);tabBtns.push(b);
    });
    var bannerHost=el('div');
    var bar=el('div','toolbar');
    var fileSel=el('select');fileSel.style.display='none';
    fileSel.addEventListener('change',function(){
      dsMutate({action:'update_run',activeDataFile:fileSel.value}).then(function(){refresh();}).catch(function(){});
    });
    var search=el('input');search.type='search';search.placeholder='搜索列值或证据…';
    search.addEventListener('input',function(){searchQuery=search.value;currentPage=1;renderBody();});
    var attnBtn=el('button','','仅看冲突 / 待审');attnBtn.type='button';
    attnBtn.addEventListener('click',function(){
      onlyAttention=!onlyAttention;currentPage=1;
      attnBtn.className=onlyAttention?'primary':'';
      attnBtn.textContent=onlyAttention?'显示全部行':'仅看冲突 / 待审';renderBody();
    });
    var colBtn=el('button','','列管理 / 筛选');colBtn.type='button';
    colBtn.addEventListener('click',function(){showColMgr=!showColMgr;renderColMgr();});
    var expCsv=el('button','primary','导出安全 CSV');expCsv.type='button';
    expCsv.addEventListener('click',function(){
      if(window.__droneSidecarBridge&&typeof window.__droneSidecarBridge.exportCsv==='function'){
        window.__droneSidecarBridge.exportCsv();
      }
    });
    var expXlsx=el('button','','导出 Excel (.xlsx)');expXlsx.type='button';
    expXlsx.addEventListener('click',downloadXlsx);
    bar.appendChild(fileSel);bar.appendChild(search);bar.appendChild(attnBtn);bar.appendChild(colBtn);bar.appendChild(expCsv);bar.appendChild(expXlsx);
    var colMgrHost=el('div');var provHost=el('div');var editorHost=el('div');var bodyHost=el('div');
    root.appendChild(tablist);root.appendChild(bannerHost);root.appendChild(bar);
    root.appendChild(colMgrHost);root.appendChild(provHost);root.appendChild(editorHost);root.appendChild(bodyHost);
    shell={tabBtns:tabBtns,bar:bar,fileSel:fileSel,bannerHost:bannerHost,colMgrHost:colMgrHost,provHost:provHost,editorHost:editorHost,bodyHost:bodyHost,search:search};
    return shell;
  }
  function renderBanner(){
    if(!shell)return;shell.bannerHost.textContent='';if(!conflictMsg)return;
    var banner=el('div','ds-banner');banner.appendChild(el('span','',conflictMsg));
    var reloadBtn=el('button','','刷新最新数据');reloadBtn.type='button';
    reloadBtn.addEventListener('click',function(){conflictMsg='';refresh(function(){if(editingRowId&&state&&draft){editBaseRevision=state.revision;renderEditor();}});});
    banner.appendChild(reloadBtn);shell.bannerHost.appendChild(banner);
  }
  function renderColMgr(){
    if(!shell||!state)return;
    shell.colMgrHost.textContent='';
    if(!showColMgr||activeTab!=='table')return;
    var cols=state.columns||[];
    var box=el('div','ds-col-mgr');
    var fCol=el('select');fCol.appendChild(el('option','','选择筛选列…'));
    cols.forEach(function(c){var o=el('option','',colLabel(c));o.value=c;if(c===filterCol)o.selected=true;fCol.appendChild(o);});
    fCol.addEventListener('change',function(){filterCol=fCol.value;currentPage=1;renderBody();});
    var fMode=el('select');
    [['text','文本包含'],['enum','枚举(逗号分隔)'],['range','数值区间']].forEach(function(p){var o=el('option','',p[1]);o.value=p[0];if(p[0]===filterMode)o.selected=true;fMode.appendChild(o);});
    fMode.addEventListener('change',function(){filterMode=fMode.value;renderColMgr();renderBody();});
    box.appendChild(fCol);box.appendChild(fMode);
    if(filterMode==='range'){
      var iMin=el('input');iMin.placeholder='最小值';iMin.value=filterMin;iMin.style.width='80px';
      var iMax=el('input');iMax.placeholder='最大值';iMax.value=filterMax;iMax.style.width='80px';
      iMin.addEventListener('input',function(){filterMin=iMin.value;currentPage=1;renderBody();});
      iMax.addEventListener('input',function(){filterMax=iMax.value;currentPage=1;renderBody();});
      box.appendChild(iMin);box.appendChild(iMax);
    }else{
      var iVal=el('input');iVal.placeholder=filterMode==='enum'?'值1,值2':'筛选词…';iVal.value=filterVal;
      iVal.addEventListener('input',function(){filterVal=iVal.value;currentPage=1;renderBody();});
      box.appendChild(iVal);
    }
    var ord=colOrder.length?colOrder.filter(function(c){return cols.includes(c);}).concat(cols.filter(function(c){return !colOrder.includes(c);})):cols.slice();
    ord.forEach(function(c,idx){
      var pill=el('span','ds-col-pill');
      var cb=el('input');cb.type='checkbox';cb.checked=!hiddenCols[c];
      cb.addEventListener('change',function(){hiddenCols[c]=!cb.checked;renderBody();});
      var mv=el('button','','←');mv.type='button';mv.disabled=idx===0;
      mv.addEventListener('click',function(){var cp=ord.slice();var t=cp[idx-1];cp[idx-1]=cp[idx];cp[idx]=t;colOrder=cp;renderColMgr();renderBody();});
      pill.appendChild(cb);pill.appendChild(el('span','',colLabel(c)));pill.appendChild(mv);box.appendChild(pill);
    });
    shell.colMgrHost.appendChild(box);
  }
  function renderEditor(){
    if(!shell)return;
    shell.editorHost.textContent='';
    if(!editingRowId||!state||!draft)return;
    var targetRow=(state.rows||[]).find(function(r){return r.id===editingRowId;});
    if(!targetRow)return;
    var cols=state.columns||[];
    var editor=el('div','ds-editor');
    editor.appendChild(el('strong','','行内修订 · '+(String((cols.length&&targetRow.values&&targetRow.values[cols[0]])??'').trim()||targetRow.id)+'（基线版本 '+editBaseRevision+'）'));
    var grid=el('div','ds-editor-grid');
    cols.forEach(function(col){
      var wrap=el('div','ds-field');wrap.appendChild(el('label','',colLabel(col)));
      var inp=el('input');inp.value=String(draft[col]??'');inp.addEventListener('input',function(){draft[col]=inp.value;});
      wrap.appendChild(inp);grid.appendChild(wrap);
    });
    editor.appendChild(grid);
    var act=el('div','toolbar');
    var saveBtn=el('button','primary','保存修订');saveBtn.type='button';saveBtn.addEventListener('click',function(){saveRowRevision(targetRow);});
    var cancelBtn=el('button','','取消');cancelBtn.type='button';cancelBtn.addEventListener('click',cancelEdit);
    act.appendChild(saveBtn);act.appendChild(cancelBtn);editor.appendChild(act);shell.editorHost.appendChild(editor);
  }
  function filterRows(allRows,cols){
    return allRows.filter(function(r){
      if(onlyAttention&&!hasAttentionFlag(r))return false;
      if(filterCol){
        var raw=r.values&&r.values[filterCol];
        if(filterMode==='range'){
          var n=parseSortNum(raw);
          if(filterMin!==''&&(isNaN(n)||n<Number(filterMin)))return false;
          if(filterMax!==''&&(isNaN(n)||n>Number(filterMax)))return false;
        }else if(filterMode==='enum'&&filterVal.trim()){
          var set=filterVal.split(',').map(function(x){return x.trim().toLowerCase();}).filter(Boolean);
          if(set.length&&!set.includes(String(raw??'').toLowerCase()))return false;
        }else if(filterVal&&!String(raw??'').toLowerCase().includes(filterVal.toLowerCase())){return false;}
      }
      if(!searchQuery)return true;
      var q=searchQuery.toLowerCase();
      return cols.some(function(c){return String((r.values&&r.values[c])??'').toLowerCase().includes(q);})||String(r.evidenceQuote||'').toLowerCase().includes(q);
    });
  }
  function renderTable(){
    if(!shell||!state)return;
    shell.bodyHost.textContent='';
    var cols=getOrderedVisibleCols();
    var rows=filterRows(state.rows||[],cols);
    if(sortSpecs.length){
      rows=rows.slice().sort(function(a,b){
        for(var i=0;i<sortSpecs.length;i++){
          var sp=sortSpecs[i],cmp=compareCells(a.values&&a.values[sp.id],b.values&&b.values[sp.id]);
          if(cmp!==0)return sp.desc?-cmp:cmp;
        }
        return 0;
      });
    }
    var totalPages=pageSize==='all'?1:Math.max(1,Math.ceil(rows.length/pageSize));
    if(currentPage>totalPages)currentPage=totalPages;
    var pageRows=pageSize==='all'?rows:rows.slice((currentPage-1)*pageSize,currentPage*pageSize);
    var wrap=el('div','table-wrap');var tbl=el('table');var thead=el('thead');var hr=el('tr');
    cols.forEach(function(col){
      var sp=sortSpecs.find(function(x){return x.id===col;});
      var arrow=sp?(sp.desc?' ▼':' ▲'):'';
      var th=el('th','sortable',colLabel(col)+arrow);
      th.title='点击排序；Shift+点击多列排序';
      th.addEventListener('click',function(ev){
        var idx=sortSpecs.findIndex(function(x){return x.id===col;});
        if(ev.shiftKey){if(idx>=0)sortSpecs[idx]={id:col,desc:!sortSpecs[idx].desc};else sortSpecs.push({id:col,desc:false});}
        else{sortSpecs=[{id:col,desc:idx>=0?!sortSpecs[idx].desc:false}];}
        renderTable();
      });
      hr.appendChild(th);
    });
    hr.appendChild(el('th','','状态'));hr.appendChild(el('th','','操作'));thead.appendChild(hr);tbl.appendChild(thead);
    var tbody=el('tbody');
    pageRows.forEach(function(row){
      var tr=el('tr');
      cols.forEach(function(col){
        var td=el('td','clickable',row.values[col]??'');
        td.title='点击查看单元格原位溯源';
        td.addEventListener('click',function(){openProvenance(row.id,col);});
        tr.appendChild(td);
      });
      var flagTd=el('td');
      (row.flags||[]).forEach(function(f){
        var fCls=f==='unit_conflict'||f==='conflict'?' ds-flag-conflict':(f==='verified'?' ds-flag-verified':'');
        flagTd.appendChild(el('span','ds-flag'+fCls,flagLabel(f)));
      });
      tr.appendChild(flagTd);
      var opTd=el('td');var opWrap=el('div','ds-row-actions');
      var provBtn=el('button','','溯源');provBtn.type='button';provBtn.addEventListener('click',function(){openProvenance(row.id,'');});
      var editBtn=el('button',hasAttentionFlag(row)?'primary':'','修订');editBtn.type='button';editBtn.addEventListener('click',function(){beginEdit(row);});
      var sendBtn=el('button','','← 带回讨论');sendBtn.type='button';
      sendBtn.addEventListener('click',function(){
        if(!window.__droneSidecarBridge)return;
        var snippet=cols.slice(0,5).map(function(c){return colLabel(c)+'='+String(row.values[c]??'');}).join(', ');
        window.__droneSidecarBridge.sendReview({reviewSnippet:snippet,locator:row.locator||('row:'+row.id),viewId:'dataset',recordId:row.id,sourceId:row.sourceLink});
      });
      opWrap.appendChild(provBtn);opWrap.appendChild(editBtn);opWrap.appendChild(sendBtn);opTd.appendChild(opWrap);tr.appendChild(opTd);tbody.appendChild(tr);
    });
    tbl.appendChild(tbody);wrap.appendChild(tbl);shell.bodyHost.appendChild(wrap);
    var pager=el('div','ds-pager');
    pager.appendChild(el('span','','共 '+rows.length+' 行 · 第 '+currentPage+' / '+totalPages+' 页'));
    var pCtrl=el('div','toolbar');
    var psSel=el('select');
    [50,100,250,'all'].forEach(function(n){var o=el('option','',n==='all'?'全部':(n+' 行/页'));o.value=String(n);if(pageSize===n)o.selected=true;psSel.appendChild(o);});
    psSel.addEventListener('change',function(){pageSize=psSel.value==='all'?'all':Number(psSel.value);currentPage=1;renderTable();});
    var pPrev=el('button','','上一页');pPrev.type='button';pPrev.disabled=currentPage<=1;pPrev.addEventListener('click',function(){currentPage-=1;renderTable();});
    var pNext=el('button','','下一页');pNext.type='button';pNext.disabled=currentPage>=totalPages;pNext.addEventListener('click',function(){currentPage+=1;renderTable();});
    pCtrl.appendChild(psSel);pCtrl.appendChild(pPrev);pCtrl.appendChild(pNext);pager.appendChild(pCtrl);shell.bodyHost.appendChild(pager);
  }
  function renderBody(){
    if(!shell||!state)return;
    if(activeTab==='pipeline')return renderPipelineTab(shell.bodyHost);
    if(activeTab==='papers')return renderPapersTab(shell.bodyHost);
    renderTable();
  }
  function render(){
    if(!state||state.empty){shell=null;root.textContent='';root.appendChild(el('div','empty',(state&&state.emptyPrompt)||DEFAULT_EMPTY));return;}
    titleEl.textContent=state.title||'数据整理工作台';
    metaEl.textContent='版本 '+state.revision+' · '+state.progress.completed+'/'+state.progress.total;
    var ui=ensureShell();
    ui.tabBtns.forEach(function(b){b.setAttribute('aria-selected',String(activeTab===b.dataset.tab));});
    ui.bar.style.display=activeTab==='table'?'flex':'none';
    var files=(state.run&&state.run.dataFiles)||[];
    if(state.run&&state.run.dataFile&&!files.includes(state.run.dataFile))files=[state.run.dataFile].concat(files);
    ui.fileSel.textContent='';
    if(files.length>1){
      ui.fileSel.style.display='';
      files.forEach(function(f){var o=el('option','',f);o.value=f;if(f===state.run.activeDataFile)o.selected=true;ui.fileSel.appendChild(o);});
    }else{ui.fileSel.style.display='none';}
    renderBanner();renderColMgr();renderProvenanceModal(ui.provHost);renderBody();
  }
  function refresh(onDone){
    fetch('/api/state',{credentials:'same-origin',headers:{'X-Drone-Instance':INSTANCE_ID}})
      .then(function(r){return r.json();}).then(function(st){state=st;render();if(typeof onDone==='function')onDone();}).catch(function(){});
  }
  refresh();
  if(typeof EventSource==='function'){var es=new EventSource('/api/events');es.onmessage=function(){refresh();};}
`;

/** Offline same-origin 3-tab Curated Dataset Viewer client script (PDF/XML/Excel provenance, .xlsx export, zero CDN). */
export function buildDatasetClientScript(instanceId: string, csrfToken?: string): string {
	const csrfInit = csrfToken
		? `if(window.__droneSidecarBridge&&typeof window.__droneSidecarBridge.setCsrfToken==='function'){window.__droneSidecarBridge.setCsrfToken(${safeScriptJson(csrfToken)});}`
		: "";
	return `(function(){\n'use strict';\nvar INSTANCE_ID=${safeScriptJson(instanceId)};var CSRF_TOKEN=${safeScriptJson(csrfToken ?? "")};${csrfInit}${DATASET_UI_HELPERS_JS}${DATASET_SCRIPT_BODY}})();`;
}
