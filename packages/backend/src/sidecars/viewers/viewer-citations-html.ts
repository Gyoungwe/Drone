import { CITATIONS_UI_EXTRA_STYLES, CITATIONS_UI_HELPERS_JS } from "./viewer-citations-ui";

export function safeScriptJson(value: unknown): string {
	return JSON.stringify(value)
		.replaceAll("<", "\\u003c")
		.replaceAll(">", "\\u003e")
		.replaceAll("&", "\\u0026")
		.replaceAll("\u2028", "\\u2028")
		.replaceAll("\u2029", "\\u2029");
}

export const CITATIONS_VIEWER_STYLES = `
.cit-layout{display:grid;grid-template-columns:minmax(280px,1fr) minmax(320px,1.15fr);gap:14px;align-items:start}
@media (max-width:720px){.cit-layout{grid-template-columns:1fr}}
.cit-pane{border:1px solid var(--canvas-border,#E4DFD5);border-radius:var(--agys-radius-panel,14px);background:var(--canvas-surface,#FFFFFF);overflow:hidden}
.cit-pane-head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;padding:10px 12px;border-bottom:1px solid var(--canvas-border,#E4DFD5);background:var(--canvas-bg,#FAF8F3)}
.cit-list{max-height:calc(100vh - 210px);overflow:auto;padding:10px}
.cit-card{border:1px solid var(--canvas-border,#E4DFD5);border-radius:10px;padding:10px 12px;margin-bottom:8px;cursor:pointer;background:var(--canvas-surface,#FFFFFF);transition:border-color .15s}
.cit-card.active{border-color:var(--agys-primary,#2F6655);box-shadow:0 0 0 2px var(--agys-primary-soft,#E8F1EE)}
.cit-chips{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.cit-chip{font-size:11px;padding:3px 8px;border-radius:999px;cursor:pointer;border:1px solid var(--canvas-border,#E4DFD5);background:var(--canvas-surface,#FFFFFF)}
.cit-chip.active{background:var(--agys-primary,#2F6655);color:#fff;border-color:transparent}
.cit-page-pill{white-space:nowrap}
.cit-page-body{padding:14px 16px;max-height:calc(100vh - 210px);overflow:auto;white-space:pre-wrap;word-break:break-word;line-height:1.72}
.cit-fallback{padding:14px 16px}
.cit-quote{margin:10px 0;padding:10px 12px;border-left:3px solid var(--agys-primary,#2F6655);background:var(--canvas-bg,#FAF8F3);border-radius:0 8px 8px 0}
mark.ev-mark{background:#FDE68A;color:#1F2421;padding:1px 3px;border-radius:3px}
.cit-verdict-supported{background:#E8F1EE;color:#2F6655}
.cit-verdict-partial{background:#FEF3C7;color:#92400E}
.cit-verdict-contradicted{background:#FEE2E2;color:#991B1B}
.cit-verdict-unverified{background:#EFECE6;color:#5F6661}
.cit-meta{font-size:11px;color:var(--canvas-muted,#5F6661);margin-top:4px}
.cit-actions{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-top:8px}
button.btn-ghost{background:transparent;color:var(--agys-primary,#2F6655);border-color:var(--canvas-border,#E4DFD5);padding:4px 8px;font-size:12px}
button.btn-ghost:hover{background:var(--agys-primary-soft,#E8F1EE);border-color:var(--agys-primary,#2F6655)}
${CITATIONS_UI_EXTRA_STYLES}`;

const CITATIONS_SCRIPT_BODY = `
  var DEFAULT_EMPTY='选择当前项目的核验记录';
  var VERDICT_LABELS={supported:'支持',partial:'部分',contradicted:'相悖',unverified:'待查'};
  var root=document.getElementById('app-root');
  var titleEl=document.getElementById('viewer-title');
  var metaEl=document.getElementById('viewer-meta');
  var state=null,selectedId='',selectedRefKey='',filterVerdict='',searchQuery='',activeTab='BIBLIOGRAPHY';
  var activePage=1,fontSize=13,shell=null,activePdfSource=null,uploadNotice=null;
  function el(tag,cls,txt){var n=document.createElement(tag);if(cls)n.className=cls;if(txt!==undefined)n.textContent=String(txt);return n;}
  function parseClaimPage(c){
    if(!c)return 1;
    if(typeof c.page==='number'&&c.page>0)return c.page;
    var m=/p\\.?\\s*(\\d+)/i.exec(String(c.locator||''));
    return m?Math.max(1,parseInt(m[1],10)):1;
  }
  function formatLocator(c){
    if(typeof c.page==='number'&&c.page>0)return '第 '+c.page+' 页';
    var m=/^p\\.?\\s*(\\d+)$/i.exec(String(c.locator||'').trim());
    return m?('第 '+m[1]+' 页'):String(c.locator||'');
  }
  function verdictLabel(v){return VERDICT_LABELS[v]||String(v||'待查');}
  function sendToChat(c){
    if(!c||!window.__droneSidecarBridge)return;
    window.__droneSidecarBridge.sendReview({
      reviewSnippet:c.claimText,locator:c.locator||('p.'+parseClaimPage(c)),
      viewId:'citations',recordId:c.id,sourceId:c.citationKey
    });
  }
  function openPdfSource(kind,refId){
    apiMutate({action:'resolve_pdf',kind:kind,refId:refId}).then(function(res){
      if(res&&res.ok&&res.data&&res.data.available&&res.data.isPdf){
        activePdfSource={kind:kind,refId:refId||'',artifactUrl:res.data.artifactUrl,filename:res.data.filename};
        renderRightPane(getActiveClaim());
      }
    }).catch(function(){});
  }
  function appendHighlighted(container,text,needle){
    var src=String(text||''),q=String(needle||'').trim();
    if(!q){container.appendChild(document.createTextNode(src));return null;}
    var idx=src.toLowerCase().indexOf(q.toLowerCase());
    if(idx<0){var sq=q.slice(0,Math.min(48,q.length));idx=sq.length>=8?src.toLowerCase().indexOf(sq.toLowerCase()):-1;if(idx>=0)q=sq;}
    if(idx<0){container.appendChild(document.createTextNode(src));return null;}
    if(idx>0)container.appendChild(document.createTextNode(src.slice(0,idx)));
    var mk=el('mark','ev-mark',src.slice(idx,idx+q.length));
    container.appendChild(mk);
    if(idx+q.length<src.length)container.appendChild(document.createTextNode(src.slice(idx+q.length)));
    return mk;
  }
  function ensureShell(){
    if(shell)return shell;
    root.textContent='';
    var noticeHost=el('div');
    var tablist=el('div','cit-tabs');
    tablist.setAttribute('role','tablist');tablist.setAttribute('aria-label','Citations Views');
    var tabBtns=[];
    [['BIBLIOGRAPHY','参考文献核验 · BIBLIOGRAPHY'],['CLAIMS','论断与证据 · CLAIMS']].forEach(function(pair){
      var b=el('button','cit-tab',pair[1]);
      b.type='button';b.setAttribute('role','tab');b.dataset.tab=pair[0];
      b.addEventListener('click',function(){
        activeTab=pair[0];
        apiMutate({action:'set_tab',tab:pair[0]}).catch(function(){});
        renderDynamic();
      });
      tablist.appendChild(b);tabBtns.push(b);
    });
    var layout=el('div','cit-layout');
    var left=el('section','cit-pane');left.setAttribute('role','tabpanel');
    var leftHead=el('div','cit-pane-head');
    var chips=el('div','cit-chips');
    var chipBtns=[];
    [['','全部'],['supported','支持'],['partial','部分'],['contradicted','相悖'],['unverified','待查']].forEach(function(pair){
      var b=el('button','cit-chip',pair[1]);b.type='button';b.dataset.verdict=pair[0];
      b.addEventListener('click',function(){filterVerdict=pair[0];renderDynamic();});
      chips.appendChild(b);chipBtns.push(b);
    });
    var search=el('input');search.type='search';search.placeholder='筛选论断 / 引文 / 参考文献…';
    search.addEventListener('input',function(){searchQuery=search.value;renderDynamic();});
    leftHead.appendChild(chips);leftHead.appendChild(search);
    left.appendChild(leftHead);
    var list=el('div','cit-list');left.appendChild(list);
    var right=el('section','cit-pane');
    layout.appendChild(left);layout.appendChild(right);
    root.appendChild(noticeHost);root.appendChild(tablist);root.appendChild(layout);
    shell={noticeHost:noticeHost,tabBtns:tabBtns,chips:chips,chipBtns:chipBtns,search:search,list:list,right:right};
    return shell;
  }
  function getActiveClaim(){
    var cs=(state&&state.claims)||[];
    return cs.find(function(c){return c.id===selectedId;})||cs[0]||null;
  }
  function renderClaimsList(ui){
    var claims=(state.claims||[]).filter(function(c){
      if(filterVerdict&&c.verdict!==filterVerdict)return false;
      if(!searchQuery)return true;
      var q=searchQuery.toLowerCase();
      return String(c.claimText||'').toLowerCase().includes(q)||String(c.citationKey||'').toLowerCase().includes(q)||String(c.evidenceQuote||'').toLowerCase().includes(q);
    });
    if(!selectedId||!claims.some(function(c){return c.id===selectedId;})){selectedId=(claims[0]&&claims[0].id)||'';if(claims[0])activePage=parseClaimPage(claims[0]);}
    if(!claims.length){ui.list.appendChild(el('div','empty','无匹配论断'));return null;}
    claims.forEach(function(c){
      var card=el('div','cit-card'+(c.id===selectedId?' active':''));
      card.addEventListener('click',function(){selectedId=c.id;activePage=parseClaimPage(c);renderDynamic();});
      card.appendChild(el('span','badge cit-verdict-'+c.verdict,verdictLabel(c.verdict)+' · '+formatLocator(c)));
      card.appendChild(el('p','',c.claimText));
      if(c.citationKey)card.appendChild(el('div','cit-meta',c.citationKey+(c.sourceTitle?' · '+c.sourceTitle:'')));
      if(Array.isArray(c.referenceVerdicts)&&c.referenceVerdicts.length){
        var mat=el('div','cit-matrix');
        c.referenceVerdicts.forEach(function(rv){mat.appendChild(el('div','cit-matrix-row',rv.refId+' ['+rv.verdict+'] '+(rv.evidence||rv.rationale||'')));});
        card.appendChild(mat);
      }
      var actions=el('div','cit-actions');
      var rev=isClaimReviewed(c);
      var revBtn=el('button','btn-ghost cit-rev-btn'+(rev?' reviewed':''),rev?'✓ 已审阅':'标记已审阅');revBtn.type='button';
      revBtn.addEventListener('click',function(ev){ev.stopPropagation();toggleReviewed('claim',c.attributedKey||c.id,!rev);});
      var btn=el('button','btn-ghost','← 带回讨论');btn.type='button';
      btn.addEventListener('click',function(ev){ev.stopPropagation();sendToChat(c);});
      actions.appendChild(revBtn);actions.appendChild(btn);card.appendChild(actions);ui.list.appendChild(card);
    });
    return claims.find(function(c){return c.id===selectedId;})||null;
  }
  function renderRightPane(activeClaim){
    var ui=shell;if(!ui||!state)return;
    ui.right.textContent='';
    var rightHead=el('div','cit-pane-head');
    var pages=state.pages||[];
    var msTitle=(activePdfSource&&activePdfSource.filename)||state.manuscriptTitle||state.manuscriptName||'原文定位面板';
    rightHead.appendChild(el('strong','',msTitle));
    var nav=el('div','cit-chips');
    if(state.manuscriptPath&&/\\.pdf$/i.test(state.manuscriptPath)){
      var msBtn=el('button','btn-ghost','稿件 PDF');msBtn.type='button';
      msBtn.addEventListener('click',function(){openPdfSource('manuscript');});nav.appendChild(msBtn);
    }
    if(pages.length&&!activePdfSource){
      var idx=pages.findIndex(function(p){return p.page===activePage;});if(idx<0){idx=0;activePage=pages[0].page;}
      var prevBtn=el('button','','‹ 上一页');prevBtn.type='button';prevBtn.disabled=idx<=0;
      prevBtn.addEventListener('click',function(){if(idx>0){activePage=pages[idx-1].page;renderDynamic();}});
      var nextBtn=el('button','','下一页 ›');nextBtn.type='button';nextBtn.disabled=idx>=pages.length-1;
      nextBtn.addEventListener('click',function(){if(idx<pages.length-1){activePage=pages[idx+1].page;renderDynamic();}});
      nav.appendChild(prevBtn);nav.appendChild(el('span','badge cit-page-pill','第 '+pages[idx].page+' / '+pages.length+' 页'));nav.appendChild(nextBtn);
    }
    var zOut=el('button','','A-');zOut.type='button';zOut.addEventListener('click',function(){fontSize=Math.max(11,fontSize-1);renderDynamic();});
    var zIn=el('button','','A+');zIn.type='button';zIn.addEventListener('click',function(){fontSize=Math.min(20,fontSize+1);renderDynamic();});
    nav.appendChild(zOut);nav.appendChild(zIn);
    if(activeClaim){
      var sendBtn=el('button','primary','← 带回讨论');sendBtn.type='button';
      sendBtn.addEventListener('click',function(){sendToChat(activeClaim);});nav.appendChild(sendBtn);
    }
    rightHead.appendChild(nav);ui.right.appendChild(rightHead);
    if(activePdfSource&&activePdfSource.artifactUrl){
      renderPdfCanvasPane(ui.right,activePdfSource.artifactUrl,activePage,activeClaim&&activeClaim.bboxes);
    }else if(pages.length){
      var pageObj=pages.find(function(p){return p.page===activePage;})||pages[0];
      var body=el('div','cit-page-body');body.style.fontSize=fontSize+'px';
      var needle=(activeClaim&&activeClaim.evidenceQuote)||(activeClaim&&activeClaim.claimText)||'';
      var markEl=appendHighlighted(body,pageObj.text,needle);ui.right.appendChild(body);
      if(markEl&&typeof markEl.scrollIntoView==='function')setTimeout(function(){markEl.scrollIntoView({block:'center',behavior:'smooth'});},0);
    }else if(activeClaim){
      var fb=el('div','cit-fallback');fb.style.fontSize=fontSize+'px';
      fb.appendChild(el('span','badge cit-verdict-'+activeClaim.verdict,verdictLabel(activeClaim.verdict)+' · '+formatLocator(activeClaim)));
      fb.appendChild(el('p','',activeClaim.claimText));
      if(activeClaim.evidenceQuote){var qBox=el('div','cit-quote');appendHighlighted(qBox,activeClaim.evidenceQuote,activeClaim.evidenceQuote);fb.appendChild(qBox);}
      if(activeClaim.notes)fb.appendChild(el('div','cit-meta','备注：'+activeClaim.notes));
      ui.right.appendChild(fb);
    }else{ui.right.appendChild(el('div','empty','点击左侧论断或参考文献查看原文与 PDF 证据高亮'));}
  }
  function renderDynamic(){
    if(!state||state.empty){shell=null;root.textContent='';root.appendChild(el('div','empty',(state&&state.emptyPrompt)||DEFAULT_EMPTY));return;}
    titleEl.textContent=state.title||'引文核验台';
    metaEl.textContent='版本 '+state.revision+' · '+state.summary.supported+'/'+state.summary.total+' 已支持 · '+(state.references||[]).length+' 文献';
    var ui=ensureShell();
    ui.noticeHost.textContent='';
    if(uploadNotice){
      var nb=el('div','cit-upload-banner');
      nb.appendChild(el('span','',uploadNotice.error?('上传失败：'+uploadNotice.error):('已上传参考 PDF ('+uploadNotice.refId+')，请点击按钮发送复核请求')));
      if(!uploadNotice.error){
        var trigBtn=el('button','primary','触发引文复核');trigBtn.type='button';
        trigBtn.addEventListener('click',function(){
          if(window.__droneSidecarBridge)window.__droneSidecarBridge.sendReview({
            reviewSnippet:'Citation Audit Trigger: uploaded reference PDF for '+uploadNotice.refId+' ('+(uploadNotice.filePath||'')+')',
            locator:'ref:'+uploadNotice.refId,viewId:'citations',sourceId:uploadNotice.refId
          });
        });
        nb.appendChild(trigBtn);
      }
      ui.noticeHost.appendChild(nb);
    }
    ui.tabBtns.forEach(function(b){b.setAttribute('aria-selected',String(activeTab===b.dataset.tab));});
    ui.chips.style.display=activeTab==='CLAIMS'?'flex':'none';
    ui.chipBtns.forEach(function(b){b.className='cit-chip'+(filterVerdict===b.dataset.verdict?' active':'');});
    ui.list.textContent='';
    var activeClaim=activeTab==='BIBLIOGRAPHY'?(renderBibliographyList(ui),getActiveClaim()):renderClaimsList(ui);
    if(!activePdfSource&&state.manuscriptPath&&/\\.pdf$/i.test(state.manuscriptPath)&&!(state.pages&&state.pages.length)){openPdfSource('manuscript');}
    renderRightPane(activeClaim);
  }
  function refresh(){
    fetch('/api/state',{credentials:'same-origin',headers:{'X-Drone-Instance':INSTANCE_ID}})
      .then(function(r){return r.json();})
      .then(function(st){state=st;if(st&&st.activeTab)activeTab=st.activeTab;renderDynamic();})
      .catch(function(){});
  }
  refresh();
  if(typeof EventSource==='function'){var es=new EventSource('/api/events');es.onmessage=function(){refresh();};}
`;

/** Offline same-origin dual-tab Citations Viewer client script (PDF.js v6+, reviewed marks, PDF upload, zero CDN). */
export function buildCitationsClientScript(instanceId: string, csrfToken?: string): string {
	const csrfInit = csrfToken
		? `if(window.__droneSidecarBridge&&typeof window.__droneSidecarBridge.setCsrfToken==='function'){window.__droneSidecarBridge.setCsrfToken(${safeScriptJson(csrfToken)});}`
		: "";
	return `(function(){\n  'use strict';\n  var INSTANCE_ID=${safeScriptJson(instanceId)};\n  var CSRF_TOKEN=${safeScriptJson(csrfToken ?? "")};\n  ${csrfInit}${CITATIONS_UI_HELPERS_JS}${CITATIONS_SCRIPT_BODY}})();`;
}
