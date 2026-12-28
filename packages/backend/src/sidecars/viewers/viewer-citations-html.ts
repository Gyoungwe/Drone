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
.cit-list{max-height:calc(100vh - 180px);overflow:auto;padding:10px}
.cit-card{border:1px solid var(--canvas-border,#E4DFD5);border-radius:10px;padding:10px 12px;margin-bottom:8px;cursor:pointer;background:var(--canvas-surface,#FFFFFF);transition:border-color .15s}
.cit-card.active{border-color:var(--agys-primary,#2F6655);box-shadow:0 0 0 2px var(--agys-primary-soft,#E8F1EE)}
.cit-chips{display:flex;flex-wrap:wrap;gap:6px}
.cit-chip{font-size:11px;padding:3px 8px;border-radius:999px;cursor:pointer;border:1px solid var(--canvas-border,#E4DFD5);background:var(--canvas-surface,#FFFFFF)}
.cit-chip.active{background:var(--agys-primary,#2F6655);color:#fff;border-color:transparent}
.cit-page-body{padding:14px 16px;max-height:calc(100vh - 180px);overflow:auto;white-space:pre-wrap;word-break:break-word;line-height:1.72}
.cit-fallback{padding:14px 16px}
.cit-quote{margin:10px 0;padding:10px 12px;border-left:3px solid var(--agys-primary,#2F6655);background:var(--canvas-bg,#FAF8F3);border-radius:0 8px 8px 0}
mark.ev-mark{background:#FDE68A;color:#1F2421;padding:1px 3px;border-radius:3px}
.cit-verdict-supported{background:#E8F1EE;color:#2F6655}
.cit-verdict-partial{background:#FEF3C7;color:#92400E}
.cit-verdict-contradicted{background:#FEE2E2;color:#991B1B}
.cit-verdict-unverified{background:#EFECE6;color:#5F6661}
.cit-meta{font-size:11px;color:var(--canvas-muted,#5F6661);margin-top:4px}
.cit-actions{display:flex;gap:6px;align-items:center;margin-top:8px}
`;

const CITATIONS_SCRIPT_BODY = `
  var DEFAULT_EMPTY='选择当前项目的核验记录';
  var root=document.getElementById('app-root');
  var titleEl=document.getElementById('viewer-title');
  var metaEl=document.getElementById('viewer-meta');
  var state=null;
  var selectedId='';
  var filterVerdict='';
  var searchQuery='';
  var activePage=1;
  var fontSize=13;
  function el(tag,cls,txt){var n=document.createElement(tag);if(cls)n.className=cls;if(txt!==undefined)n.textContent=String(txt);return n;}
  function parseClaimPage(c){
    if(!c)return 1;
    if(typeof c.page==='number'&&c.page>0)return c.page;
    var m=/p\\.?\\s*(\\d+)/i.exec(String(c.locator||''));
    return m?Math.max(1,parseInt(m[1],10)):1;
  }
  function sendToChat(c){
    if(!c||!window.__droneSidecarBridge)return;
    window.__droneSidecarBridge.sendReview({
      reviewSnippet:c.claimText,
      locator:c.locator||('p.'+parseClaimPage(c)),
      viewId:'citations',
      recordId:c.id,
      sourceId:c.citationKey
    });
  }
  function appendHighlighted(container,text,needle){
    var src=String(text||'');
    var q=String(needle||'').trim();
    if(!q){container.appendChild(document.createTextNode(src));return null;}
    var idx=src.toLowerCase().indexOf(q.toLowerCase());
    if(idx<0){
      var shortQ=q.slice(0,Math.min(48,q.length));
      idx=shortQ.length>=8?src.toLowerCase().indexOf(shortQ.toLowerCase()):-1;
      if(idx>=0)q=shortQ;
    }
    if(idx<0){container.appendChild(document.createTextNode(src));return null;}
    if(idx>0)container.appendChild(document.createTextNode(src.slice(0,idx)));
    var mk=el('mark','ev-mark',src.slice(idx,idx+q.length));
    container.appendChild(mk);
    if(idx+q.length<src.length)container.appendChild(document.createTextNode(src.slice(idx+q.length)));
    return mk;
  }
  function render(){
    if(!state||state.empty){
      root.textContent='';
      root.appendChild(el('div','empty',(state&&state.emptyPrompt)||DEFAULT_EMPTY));
      return;
    }
    titleEl.textContent=state.title||'Citations Viewer';
    metaEl.textContent='Rev '+state.revision+' · '+state.summary.supported+'/'+state.summary.total+' supported';
    var claims=(state.claims||[]).filter(function(c){
      if(filterVerdict&&c.verdict!==filterVerdict)return false;
      if(!searchQuery)return true;
      var q=searchQuery.toLowerCase();
      return String(c.claimText||'').toLowerCase().includes(q)||
        String(c.citationKey||'').toLowerCase().includes(q)||
        String(c.evidenceQuote||'').toLowerCase().includes(q);
    });
    if(!selectedId||!claims.some(function(c){return c.id===selectedId;})){
      selectedId=(claims[0]&&claims[0].id)||'';
      if(claims[0])activePage=parseClaimPage(claims[0]);
    }
    var activeClaim=claims.find(function(c){return c.id===selectedId;})||null;
    root.textContent='';
    var layout=el('div','cit-layout');
    var left=el('section','cit-pane');
    var leftHead=el('div','cit-pane-head');
    var chips=el('div','cit-chips');
    [['','全部'],['supported','支持'],['partial','部分'],['contradicted','相悖'],['unverified','待查']].forEach(function(pair){
      var b=el('button','cit-chip'+(filterVerdict===pair[0]?' active':''),pair[1]);
      b.type='button';
      b.addEventListener('click',function(){filterVerdict=pair[0];render();});
      chips.appendChild(b);
    });
    var search=el('input');
    search.type='search';
    search.placeholder='筛选论断 / 引文…';
    search.value=searchQuery;
    search.addEventListener('input',function(){searchQuery=search.value;render();});
    leftHead.appendChild(chips);
    leftHead.appendChild(search);
    left.appendChild(leftHead);
    var list=el('div','cit-list');
    if(!claims.length){list.appendChild(el('div','empty','无匹配论断'));}
    claims.forEach(function(c){
      var card=el('div','cit-card'+(c.id===selectedId?' active':''));
      card.addEventListener('click',function(){
        selectedId=c.id;
        activePage=parseClaimPage(c);
        render();
      });
      card.appendChild(el('span','badge cit-verdict-'+c.verdict,c.verdict+' · '+c.locator));
      card.appendChild(el('p','',c.claimText));
      if(c.citationKey)card.appendChild(el('div','cit-meta',c.citationKey+(c.sourceTitle?' · '+c.sourceTitle:'')));
      var actions=el('div','cit-actions');
      var btn=el('button','primary','← 带回讨论');
      btn.type='button';
      btn.addEventListener('click',function(ev){ev.stopPropagation();sendToChat(c);});
      actions.appendChild(btn);
      card.appendChild(actions);
      list.appendChild(card);
    });
    left.appendChild(list);
    var right=el('section','cit-pane');
    var rightHead=el('div','cit-pane-head');
    var pages=state.pages||[];
    var msTitle=state.manuscriptTitle||state.manuscriptName||'原文定位面板';
    rightHead.appendChild(el('strong','',msTitle));
    var nav=el('div','cit-chips');
    if(pages.length){
      var idx=pages.findIndex(function(p){return p.page===activePage;});
      if(idx<0){idx=0;activePage=pages[0].page;}
      var prevBtn=el('button','','‹ 上一页');
      prevBtn.type='button';
      prevBtn.disabled=idx<=0;
      prevBtn.addEventListener('click',function(){if(idx>0){activePage=pages[idx-1].page;render();}});
      var pageInd=el('span','badge','p.'+pages[idx].page+' / '+pages.length);
      var nextBtn=el('button','','下一页 ›');
      nextBtn.type='button';
      nextBtn.disabled=idx>=pages.length-1;
      nextBtn.addEventListener('click',function(){if(idx<pages.length-1){activePage=pages[idx+1].page;render();}});
      nav.appendChild(prevBtn);nav.appendChild(pageInd);nav.appendChild(nextBtn);
    }
    var zOut=el('button','','A-');zOut.type='button';
    zOut.addEventListener('click',function(){fontSize=Math.max(11,fontSize-1);render();});
    var zIn=el('button','','A+');zIn.type='button';
    zIn.addEventListener('click',function(){fontSize=Math.min(20,fontSize+1);render();});
    nav.appendChild(zOut);nav.appendChild(zIn);
    if(activeClaim){
      var sendBtn=el('button','primary','← 带回讨论');
      sendBtn.type='button';
      sendBtn.addEventListener('click',function(){sendToChat(activeClaim);});
      nav.appendChild(sendBtn);
    }
    rightHead.appendChild(nav);
    right.appendChild(rightHead);
    if(pages.length){
      var pageObj=pages.find(function(p){return p.page===activePage;})||pages[0];
      var body=el('div','cit-page-body');
      body.style.fontSize=fontSize+'px';
      var needle=(activeClaim&&activeClaim.evidenceQuote)||(activeClaim&&activeClaim.claimText)||'';
      var markEl=appendHighlighted(body,pageObj.text,needle);
      right.appendChild(body);
      if(markEl&&typeof markEl.scrollIntoView==='function'){
        setTimeout(function(){markEl.scrollIntoView({block:'center',behavior:'smooth'});},0);
      }
    }else if(activeClaim){
      var fb=el('div','cit-fallback');
      fb.style.fontSize=fontSize+'px';
      fb.appendChild(el('span','badge cit-verdict-'+activeClaim.verdict,activeClaim.verdict+' · '+activeClaim.locator));
      fb.appendChild(el('p','',activeClaim.claimText));
      if(activeClaim.evidenceQuote){
        var qBox=el('div','cit-quote');
        appendHighlighted(qBox,activeClaim.evidenceQuote,activeClaim.evidenceQuote);
        fb.appendChild(qBox);
      }
      if(activeClaim.notes)fb.appendChild(el('div','cit-meta','备注：'+activeClaim.notes));
      right.appendChild(fb);
    }else{
      right.appendChild(el('div','empty','点击左侧论断查看原文定位与证据高亮'));
    }
    layout.appendChild(left);
    layout.appendChild(right);
    root.appendChild(layout);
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

/** Offline same-origin dual-pane Citations Viewer client script (strict textNode/createElement DOM rendering). */
export function buildCitationsClientScript(instanceId: string, csrfToken?: string): string {
	const csrfInit = csrfToken
		? `if(window.__droneSidecarBridge&&typeof window.__droneSidecarBridge.setCsrfToken==='function'){window.__droneSidecarBridge.setCsrfToken(${safeScriptJson(csrfToken)});}`
		: "";
	return `(function(){\n  'use strict';\n  var INSTANCE_ID=${safeScriptJson(instanceId)};\n  ${csrfInit}${CITATIONS_SCRIPT_BODY}})();`;
}
