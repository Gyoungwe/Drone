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
.cit-layout{display:grid;grid-template-columns:minmax(280px,1fr) minmax(340px,1.2fr);gap:0;align-items:stretch;border-top:1px solid var(--canvas-border,#DDD9CE)}
@media (max-width:720px){.cit-layout{grid-template-columns:1fr}}
.cit-pane{border:none;border-radius:0;background:var(--canvas-surface,#FFFFFF);overflow:hidden}
.cit-pane-left{background:var(--canvas-bg,#FAF8F3);border-right:1px solid var(--canvas-border,#DDD9CE)}
@media (max-width:720px){.cit-pane-left{border-right:none;border-bottom:1px solid var(--canvas-border,#DDD9CE)}}
.cit-pane-head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;padding:12px 16px;border-bottom:1px solid var(--canvas-border,#DDD9CE);background:transparent}
.cit-list{max-height:calc(100vh - 180px);overflow:auto;padding:4px 0}
.cit-card{border:none;border-bottom:1px solid var(--canvas-border,#DDD9CE);border-left:2.5px solid transparent;border-radius:0;padding:12px 14px;margin-bottom:0;cursor:pointer;background:transparent;transition:background .12s,border-color .12s}
.cit-card:hover{background:var(--surface-subtle,#F4F2EB)}
.cit-card.active{border-left-color:var(--agys-primary,#2F6655);background:var(--canvas-surface,#FFFFFF)}
.cit-card-head{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin-bottom:4px}
.cit-card p{margin:4px 0}
.cit-chips{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.cit-chip{font-size:11px;padding:3px 9px;border-radius:999px;cursor:pointer;border:1px solid var(--canvas-border,#DDD9CE);background:var(--canvas-surface,#FFFFFF);color:var(--canvas-muted,#5A574E)}
.cit-chip.active{background:var(--agys-primary,#2F6655);color:#FAF8F3;border-color:transparent}
.cit-zoom-group{display:inline-flex;align-items:center;border:1px solid var(--canvas-border,#DDD9CE);border-radius:var(--agys-radius-control,8px);overflow:hidden;background:var(--canvas-surface,#FFFFFF)}
.cit-zoom-group button{border:none;border-radius:0;padding:4px 8px;font-size:12px;background:transparent;color:var(--canvas-ink,#1F1E1A);min-width:26px}
.cit-zoom-group button:hover:not(:disabled){background:var(--surface-hover,#ECE9E0)}
.cit-zoom-val{min-width:46px;font-variant-numeric:tabular-nums;border-left:1px solid var(--canvas-border,#DDD9CE) !important;border-right:1px solid var(--canvas-border,#DDD9CE) !important;color:var(--canvas-muted,#5A574E) !important}
.cit-page-pill{white-space:nowrap}
.cit-page-body{padding:18px 20px;max-height:calc(100vh - 180px);overflow:auto;white-space:pre-wrap;word-break:break-word;line-height:1.72}
.cit-fallback{padding:18px 20px}
.cit-quote{margin:10px 0;padding:10px 12px;border-left:3px solid var(--agys-primary,#2F6655);background:var(--canvas-bg,#FAF8F3);border-radius:0 8px 8px 0}
mark.ev-mark{background:#F7E7C4;color:#1F1E1A;padding:1px 3px;border-radius:3px}
.cit-verdict-supported{background:#E2EDE8;color:#2F6655}
.cit-verdict-partial{background:#F7EFE2;color:#92400E}
.cit-verdict-contradicted{background:#F9ECEC;color:#B83B3B}
.cit-verdict-unverified{background:#EFECE6;color:#5A574E}
.cit-meta{font-size:12px;color:var(--canvas-muted,#5A574E);margin-top:4px}
.cit-actions{display:flex;flex-wrap:wrap;gap:4px;align-items:center;margin-top:8px}
button.btn-ghost{background:transparent;color:var(--canvas-muted,#5A574E);border:1px solid transparent;padding:4px 8px;font-size:12px;border-radius:var(--agys-radius-control,8px);transition:background .12s,color .12s}
button.btn-ghost:hover:not(:disabled){background:var(--surface-hover,#ECE9E0);color:var(--canvas-ink,#1F1E1A)}
${CITATIONS_UI_EXTRA_STYLES}`;

const CITATIONS_SCRIPT_BODY = `
  var DEFAULT_EMPTY='选择当前项目的核验记录';
  var VERDICT_LABELS={supported:'支持',partial:'部分',contradicted:'相悖',unverified:'待查'};
  var RV_LABELS={SUPPORTED:'支持',INCONCLUSIVE:'待定',NO_FULLTEXT:'缺全文'};
  var root=document.getElementById('app-root');
  var titleEl=document.getElementById('viewer-title');
  var metaEl=document.getElementById('viewer-meta');
  var state=null,selectedId='',selectedRefKey='',filterVerdict='',searchQuery='',activeTab='BIBLIOGRAPHY';
  var activePage=1,zoomPct=100,pdfTotalPages=0,shell=null,activePdfSource=null,uploadNotice=null;
  function el(tag,cls,txt){var n=document.createElement(tag);if(cls)n.className=cls;if(txt!==undefined)n.textContent=String(txt);return n;}
  function formatRefNum(key,fallbackIdx){
    var refs=(state&&state.references)||[];
    var idx=refs.findIndex(function(r){return r.key===key;});
    if(idx>=0)return '['+(idx+1)+']';
    var m=/^ref[-_]?(\\d+)$/i.exec(String(key||'').trim());
    if(m)return '['+parseInt(m[1],10)+']';
    return typeof fallbackIdx==='number'?('['+(fallbackIdx+1)+']'):String(key||'');
  }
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
        if(kind==='reference')activePage=1;
        pdfTotalPages=0;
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
  function findPdfClaimBoxes(items,vp,claim){
    if(!claim||!Array.isArray(items)||!items.length||!vp||!(vp.width>0)||!(vp.height>0)||typeof vp.convertToViewportPoint!=='function')return [];
    var flat='',spans=[];
    for(var i=0;i<items.length;i++){
      var it=items[i],s=String(it&&it.str||'').replace(/\\s+/g,' ').trim();
      if(!s)continue;
      if(flat)flat+=' ';
      var st=flat.length;flat+=s;spans.push({start:st,end:flat.length,item:it});
    }
    var low=flat.toLowerCase();
    var refObj=((state&&state.references)||[]).find(function(r){return r.key===claim.citationKey;});
    var refAuthor=refObj&&refObj.authors?String(refObj.authors).split(/[,;\\s]+/)[0]:'';
    var refNum=claim.citationKey?formatRefNum(claim.citationKey):'';
    var needles=[claim.snippet,claim.evidenceQuote,claim.claimText,refNum,refAuthor].map(function(x){
      return String(x||'').replace(/\\s+/g,' ').trim().toLowerCase();
    }).filter(Boolean);
    var hitStart=-1,hitEnd=-1;
    for(var n=0;n<needles.length&&hitStart<0;n++){
      var q=needles[n],probes=[q];
      if(q.length>42)probes.push(q.slice(0,42),q.slice(Math.floor(q.length/3),Math.floor(q.length/3)+32));
      if(q.length>20)probes.push(q.slice(0,22));
      for(var p=0;p<probes.length;p++){
        var pr=probes[p];if(pr.length<2)continue;
        var pos=low.indexOf(pr);
        if(pos>=0){hitStart=pos;hitEnd=pos+pr.length;break;}
      }
    }
    if(hitStart<0)return [];
    var rects=[];
    for(var k=0;k<spans.length;k++){
      var sp=spans[k];
      if(sp.end<=hitStart||sp.start>=hitEnd)continue;
      var tr=sp.item.transform;
      if(!Array.isArray(tr)||tr.length<6)continue;
      var h=Math.abs(sp.item.height||Math.hypot(tr[2],tr[3])||10),w=Math.abs(sp.item.width||0);
      if(w<=0)continue;
      var c01=function(v){return Math.max(0,Math.min(1,v));};
      var p0=vp.convertToViewportPoint(tr[4],tr[5]-h*0.2),p1=vp.convertToViewportPoint(tr[4]+w,tr[5]+h*1.05);
      if(!Array.isArray(p0)||p0.length<2||!Array.isArray(p1)||p1.length<2||![p0[0],p0[1],p1[0],p1[1]].every(Number.isFinite))continue;
      var x0=c01(Math.min(p0[0],p1[0])/vp.width),y0=c01(Math.min(p0[1],p1[1])/vp.height);
      var x1=c01(Math.max(p0[0],p1[0])/vp.width),y1=c01(Math.max(p0[1],p1[1])/vp.height);
      if(x1<=x0||y1<=y0)continue;
      var prev=rects[rects.length-1];
      if(prev&&Math.abs(prev[1]-y0)<0.015&&x0<=prev[2]+0.03){prev[2]=Math.max(prev[2],x1);prev[1]=Math.min(prev[1],y0);prev[3]=Math.max(prev[3],y1);}
      else rects.push([x0,y0,x1,y1]);
    }
    return rects;
  }
  function ensureShell(){
    if(shell)return shell;
    root.textContent='';
    var noticeHost=el('div');
    var tablist=el('div','cit-tabs');
    tablist.setAttribute('role','tablist');tablist.setAttribute('aria-label','Citations Views');
    var tabBtns=[];
    [['BIBLIOGRAPHY','参考文献核验'],['CLAIMS','论断与证据']].forEach(function(pair){
      var b=el('button','cit-tab',pair[1]);
      b.type='button';b.setAttribute('role','tab');b.dataset.tab=pair[0];
      b.addEventListener('click',function(){
        activeTab=pair[0];
        apiMutate({action:'set_tab',tab:pair[0]}).catch(function(){});
        if(pair[0]==='CLAIMS'&&state&&state.manuscriptPath&&/\\.pdf$/i.test(state.manuscriptPath)&&(!activePdfSource||activePdfSource.kind!=='manuscript')){
          openPdfSource('manuscript');
        }
        renderDynamic();
      });
      tablist.appendChild(b);tabBtns.push(b);
    });
    var layout=el('div','cit-layout');
    var left=el('section','cit-pane cit-pane-left');left.setAttribute('role','tabpanel');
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
    var right=el('section','cit-pane cit-pane-right');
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
      card.addEventListener('click',function(){
        selectedId=c.id;activePage=parseClaimPage(c);
        if(state&&state.manuscriptPath&&/\\.pdf$/i.test(state.manuscriptPath)&&(!activePdfSource||activePdfSource.kind!=='manuscript')){
          openPdfSource('manuscript');
        }
        renderDynamic();
      });
      var head=el('div','cit-card-head');
      if(c.citationKey)head.appendChild(el('span','cit-ref-idx',formatRefNum(c.citationKey)));
      head.appendChild(el('span','badge cit-verdict-'+c.verdict,verdictLabel(c.verdict)+' · '+formatLocator(c)));
      card.appendChild(head);
      card.appendChild(el('p','',c.claimText));
      if(c.sourceTitle)card.appendChild(el('div','cit-meta',c.sourceTitle));
      if(Array.isArray(c.referenceVerdicts)&&c.referenceVerdicts.length){
        var mat=el('div','cit-matrix');
        c.referenceVerdicts.forEach(function(rv){
          mat.appendChild(el('div','cit-matrix-row',formatRefNum(rv.refId)+' · '+(RV_LABELS[rv.verdict]||rv.verdict)+' '+(rv.evidence||rv.rationale||'')));
        });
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
    if(state.manuscriptPath&&/\\.pdf$/i.test(state.manuscriptPath)&&(!activePdfSource||activePdfSource.kind!=='manuscript')){
      var msBtn=el('button','btn-ghost','稿件 PDF');msBtn.type='button';
      msBtn.addEventListener('click',function(){openPdfSource('manuscript');});nav.appendChild(msBtn);
    }
    var pagePill=null,pdfPrev=null,pdfNext=null;
    if(pages.length&&!activePdfSource){
      var idx=pages.findIndex(function(p){return p.page===activePage;});if(idx<0){idx=0;activePage=pages[0].page;}
      var prevBtn=el('button','btn-ghost','‹ 上一页');prevBtn.type='button';prevBtn.disabled=idx<=0;
      prevBtn.addEventListener('click',function(){if(idx>0){activePage=pages[idx-1].page;renderDynamic();}});
      var nextBtn=el('button','btn-ghost','下一页 ›');nextBtn.type='button';nextBtn.disabled=idx>=pages.length-1;
      nextBtn.addEventListener('click',function(){if(idx<pages.length-1){activePage=pages[idx+1].page;renderDynamic();}});
      nav.appendChild(prevBtn);nav.appendChild(el('span','badge cit-page-pill','第 '+pages[idx].page+' / '+pages.length+' 页'));nav.appendChild(nextBtn);
    }else if(activePdfSource){
      pdfPrev=el('button','btn-ghost','‹ 上一页');pdfPrev.type='button';pdfPrev.disabled=activePage<=1;
      pdfPrev.addEventListener('click',function(){if(activePage>1){activePage-=1;renderRightPane(activeClaim);}});
      pagePill=el('span','badge cit-page-pill','第 '+activePage+' / '+(pdfTotalPages||'…')+' 页');
      pdfNext=el('button','btn-ghost','下一页 ›');pdfNext.type='button';pdfNext.disabled=pdfTotalPages>0&&activePage>=pdfTotalPages;
      pdfNext.addEventListener('click',function(){if(!pdfTotalPages||activePage<pdfTotalPages){activePage+=1;renderRightPane(activeClaim);}});
      nav.appendChild(pdfPrev);nav.appendChild(pagePill);nav.appendChild(pdfNext);
    }
    var zGrp=el('div','cit-zoom-group');
    var zOut=el('button','','-');zOut.type='button';zOut.setAttribute('aria-label','缩小');zOut.disabled=zoomPct<=70;
    zOut.addEventListener('click',function(){zoomPct=Math.max(70,zoomPct-10);renderRightPane(activeClaim);});
    var zReset=el('button','cit-zoom-val',zoomPct+'%');zReset.type='button';zReset.title='重置为 100%';
    zReset.addEventListener('click',function(){zoomPct=100;renderRightPane(activeClaim);});
    var zIn=el('button','','+');zIn.type='button';zIn.setAttribute('aria-label','放大');zIn.disabled=zoomPct>=180;
    zIn.addEventListener('click',function(){zoomPct=Math.min(180,zoomPct+10);renderRightPane(activeClaim);});
    zGrp.appendChild(zOut);zGrp.appendChild(zReset);zGrp.appendChild(zIn);nav.appendChild(zGrp);
    if(activeClaim){
      var sendBtn=el('button','btn-ghost','← 带回讨论');sendBtn.type='button';
      sendBtn.addEventListener('click',function(){sendToChat(activeClaim);});nav.appendChild(sendBtn);
    }
    rightHead.appendChild(nav);ui.right.appendChild(rightHead);
    var bodyFontPx=Math.round(13*(zoomPct/100));
    if(activePdfSource&&activePdfSource.artifactUrl){
      var highlightClaim=activeTab==='CLAIMS'?activeClaim:null;
      renderPdfCanvasPane(ui.right,activePdfSource.artifactUrl,activePage,highlightClaim,function(tot){
        activePage=Math.max(1,Math.min(activePage,tot));
        pdfTotalPages=tot;
        if(pagePill)pagePill.textContent='第 '+activePage+' / '+tot+' 页';
        if(pdfPrev)pdfPrev.disabled=activePage<=1;
        if(pdfNext)pdfNext.disabled=activePage>=tot;
      });
    }else if(pages.length){
      var pageObj=pages.find(function(p){return p.page===activePage;})||pages[0];
      var body=el('div','cit-page-body');body.style.fontSize=bodyFontPx+'px';
      var needle=(activeClaim&&activeClaim.snippet)||(activeClaim&&activeClaim.evidenceQuote)||(activeClaim&&activeClaim.claimText)||'';
      var markEl=appendHighlighted(body,pageObj.text,needle);ui.right.appendChild(body);
      if(markEl&&typeof markEl.scrollIntoView==='function')setTimeout(function(){markEl.scrollIntoView({block:'center',behavior:'smooth'});},0);
    }else if(activeClaim){
      var fb=el('div','cit-fallback');fb.style.fontSize=bodyFontPx+'px';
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
    metaEl.textContent='版本 '+state.revision+' · '+state.summary.supported+'/'+state.summary.total+' 已支持 · '+(state.references||[]).length+' 篇文献';
    var ui=ensureShell();
    ui.noticeHost.textContent='';
    if(uploadNotice){
      var nb=el('div','cit-upload-banner');
      var refTag=formatRefNum(uploadNotice.refId);
      nb.appendChild(el('span','',uploadNotice.error?('上传失败：'+uploadNotice.error):('已上传参考 PDF ('+refTag+')，请点击按钮发送复核请求')));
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
