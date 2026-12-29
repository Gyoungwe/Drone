import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdir, realpath, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { hasControlChar } from "@gyoungwe/drone-contracts";
import * as sg from "../../nsh-host/handlers/settings-guards";
import { NshHostError } from "../../nsh-host/types";
import type { ArtifactAccessRegistry } from "../artifact-access";
import type { CitationsViewerEngine } from "./citations";
import { resolveSafeViewerFileSync } from "./citations-file-loader";
import { OFFLINE_PDFJS_SCRIPT_URL, OFFLINE_PDFJS_WORKER_URL } from "./offline-pdfjs-assets";

const PDF_MAGIC = Buffer.from("%PDF-");
const MAX_UPLOAD_PDF_BYTES = 10 * 1024 * 1024;
const SAFE_REF_ID_RE = /^[A-Za-z0-9._-]{1,128}$/u;

export function dispatchCitationsProxyMutate(
	citations: CitationsViewerEngine,
	registry: ArtifactAccessRegistry,
	projectCwd: string | undefined,
	p: Readonly<Record<string, unknown>>,
): Promise<unknown> | unknown {
	const act = typeof p.action === "string" ? p.action : "";
	if (act === "set_filter") return citations.setFilter(p);
	if (act === "select_claim" && typeof p.claimId === "string") return citations.selectClaim(p.claimId);
	if (act === "set_tab" && (p.tab === "BIBLIOGRAPHY" || p.tab === "CLAIMS"))
		return citations.setActiveTab(p.tab);
	if (act === "set_reviewed" && (p.kind === "reference" || p.kind === "claim") && typeof p.key === "string") {
		return citations.setReviewed({ kind: p.kind, key: p.key, reviewed: Boolean(p.reviewed) });
	}
	if (act === "resolve_pdf") return resolveCitationsPdfArtifact(citations, registry, projectCwd, p);
	throw new NshHostError("INVALID_ARGS", `Unsupported mutate action: ${act}`);
}

export async function resolveCitationsPdfArtifact(
	citations: CitationsViewerEngine,
	registry: ArtifactAccessRegistry,
	projectCwd: string | undefined,
	payload: Readonly<Record<string, unknown>>,
) {
	if (!projectCwd) throw new NshHostError("INVALID_ARGS", "Sidecar instance has no projectCwd");
	const st = citations.getState();
	const kind = payload.kind === "reference" ? "reference" : "manuscript";
	const refId = typeof payload.refId === "string" ? payload.refId.trim() : "";
	let relPath = "";
	if (kind === "manuscript") {
		relPath = st.manuscriptPath ?? "";
	} else {
		const ref = st.references.find((r) => r.key === refId);
		const mapped =
			st.referencesPaths && Object.hasOwn(st.referencesPaths, refId) ? st.referencesPaths[refId] : undefined;
		relPath = mapped ?? ref?.referencePath ?? "";
	}
	if (!relPath) return { available: false, kind, refId: refId || undefined };
	const resolved = resolveSafeViewerFileSync([projectCwd], relPath, { allowMissing: true });
	if (!resolved.exists || !resolved.canonicalPath) {
		return { available: false, kind, refId: refId || undefined, path: resolved.normalizedPath };
	}
	const meta = await registry.registerFile({ projectCwd, filePath: resolved.normalizedPath });
	return {
		available: true,
		kind,
		refId: refId || undefined,
		artifactId: meta.artifactId,
		artifactUrl: `/api/artifacts/${meta.artifactId}`,
		filename: meta.filename,
		mimeType: meta.mimeType,
		isPdf: meta.mimeType === "application/pdf",
	};
}

export function computeCitationsUploadBucket(state: {
	readonly sessionId?: string;
	readonly manuscriptPath?: string;
	readonly extractionPath?: string;
	readonly title?: string;
}): string {
	const sessKey = state.sessionId?.trim() || "default";
	const docKey =
		state.manuscriptPath?.trim() || state.extractionPath?.trim() || state.title?.trim() || "audit";
	const sessHash = createHash("sha256").update(sessKey).digest("hex").slice(0, 8);
	const docHash = createHash("sha256").update(docKey).digest("hex").slice(0, 8);
	return `s-${sessHash}-m-${docHash}`;
}

export async function saveUploadedReferencePdf(
	citations: CitationsViewerEngine,
	registry: ArtifactAccessRegistry,
	projectCwd: string | undefined,
	payload: Readonly<Record<string, unknown>>,
) {
	if (!projectCwd) throw new NshHostError("INVALID_ARGS", "Sidecar instance has no projectCwd");
	const refId = typeof payload.refId === "string" ? payload.refId.trim() : "";
	const ctrl = hasControlChar(refId, { includeLineSeparators: true });
	if (!refId || !SAFE_REF_ID_RE.test(refId) || refId.includes("..") || sg.isPrototypeKey(refId) || ctrl) {
		throw new NshHostError("INVALID_ARGS", "Invalid reference ID for PDF upload");
	}
	const b64 = typeof payload.dataBase64 === "string" ? payload.dataBase64.replaceAll(/\s+/gu, "") : "";
	if (!b64 || b64.length > Math.ceil((MAX_UPLOAD_PDF_BYTES * 4) / 3) + 4) {
		throw new NshHostError("PAYLOAD_TOO_LARGE", "Reference PDF exceeds 10 MiB limit or is empty");
	}
	if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(b64)) {
		throw new NshHostError("INVALID_ARGS", "Invalid base64 PDF content");
	}
	const raw = Buffer.from(b64, "base64");
	if (raw.length < 5 || raw.length > MAX_UPLOAD_PDF_BYTES) {
		throw new NshHostError("PAYLOAD_TOO_LARGE", "Reference PDF exceeds 10 MiB limit or is empty");
	}
	if (!raw.subarray(0, 5).equals(PDF_MAGIC)) {
		throw new NshHostError("INVALID_ARGS", "Uploaded file is not a valid PDF (%PDF- header required)");
	}
	const canonicalProj = await realpath(resolve(projectCwd));
	sg.assertNotProtectedDir(canonicalProj);
	const bucket = computeCitationsUploadBucket(citations.getState());
	const uploadDir = join(canonicalProj, ".drone-citations-uploads", bucket);
	await mkdir(uploadDir, { recursive: true, mode: 0o700 });
	await sg.assertNoSymlinkAncestors(uploadDir);
	const relPath = `.drone-citations-uploads/${bucket}/${refId}.pdf`;
	const finalPath = resolve(canonicalProj, relPath);
	if (!sg.isWithinDirectory(finalPath, canonicalProj)) {
		throw new NshHostError("FORBIDDEN", "Upload path escapes project boundary");
	}
	await sg.assertNoSymlinkAncestors(finalPath);
	const existing = await lstat(finalPath).catch(() => null);
	if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
		throw new NshHostError("FORBIDDEN", "Refused symlink or non-file at reference PDF target");
	}
	const tmpPath = `${finalPath}.${randomBytes(8).toString("hex")}.tmp`;
	await writeFile(tmpPath, raw, { mode: 0o600, flag: "wx" });
	await rename(tmpPath, finalPath);
	const attached = citations.attachReferencePdf({ refId, filePath: relPath });
	const meta = await registry.registerFile({ projectCwd: canonicalProj, filePath: relPath });
	return { ...attached, artifactId: meta.artifactId, artifactUrl: `/api/artifacts/${meta.artifactId}` };
}

/** Client-side styles for dual tabs, bibliography diff cards, reviewed badges, PDF canvas + bbox overlays. */
export const CITATIONS_UI_EXTRA_STYLES = `
.cit-tabs{display:flex;gap:4px;margin-bottom:0;overflow-x:auto}
.cit-tab{position:relative;border:none;border-radius:0;background:transparent;padding:8px 14px;font-weight:600;color:var(--canvas-muted,#5A574E);flex:none}
.cit-tab[aria-selected="true"]{color:var(--agys-primary,#2F6655)}
.cit-tab[aria-selected="true"]::after{content:"";position:absolute;inset:auto 0 0;border-block-end:2.5px solid var(--agys-primary,#2F6655)}
.cit-ref-idx{display:inline-block;padding:2px 6px;border-radius:6px;font-size:11px;font-weight:600;background:var(--surface-subtle,#F4F2EB);color:var(--canvas-ink,#1F1E1A);font-variant-numeric:tabular-nums}
.cit-v-CORRECT{background:#E2EDE8;color:#2F6655}
.cit-v-MINOR_INCONSISTENCY{background:#F7EFE2;color:#92400E}
.cit-v-MAJOR_INCONSISTENCY{background:#F9ECEC;color:#B83B3B}
.cit-v-SKIPPED{background:#EFECE6;color:#5A574E}
.cit-diff-tbl{width:100%;font-size:12px;margin-top:8px;border-collapse:collapse}
.cit-diff-tbl th,.cit-diff-tbl td{padding:4px 6px;border:1px solid var(--canvas-border,#DDD9CE)}
.cit-diff-miss{background:#F7EFE2;color:#92400E}
.cit-rev-btn.reviewed{background:#E2EDE8;color:#2F6655}
.cit-file-hidden{display:none}
.cit-upload-btn{color:var(--agys-primary,#2F6655)}
.cit-upload-banner{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 12px;margin-bottom:10px;border-radius:10px;background:var(--agys-primary-soft,#E2EDE8);color:var(--agys-primary,#2F6655);border:1px solid var(--agys-primary,#2F6655)}
.cit-pdf-scroll{max-height:calc(100vh - 180px);overflow:auto;padding:20px 18px 24px;background:var(--canvas-bg,#FAF8F3);display:flex;flex-direction:column;align-items:center;gap:16px}
.cit-evidence-strip{width:100%;max-width:720px;padding:8px 12px;border-left:3px solid var(--agys-primary,#2F6655);background:#FBF5E6;color:var(--canvas-ink,#1F1E1A);font-size:12px;line-height:1.55;border-radius:0 8px 8px 0}
.cit-pdf-page{position:relative;background:#fff;border:1px solid var(--canvas-border,#DDD9CE)}
.cit-pdf-page canvas{display:block;max-width:100%;height:auto}
.cit-bbox-layer{position:absolute;inset:0;pointer-events:none}
.cit-bbox-box{position:absolute;background:rgba(245,194,107,.38);border:1.5px solid rgba(47,102,85,.82);border-radius:3px;mix-blend-mode:multiply}
.cit-matrix{margin-top:6px;display:flex;flex-direction:column;gap:4px}
.cit-matrix-row{font-size:12px;padding:4px 8px;border-radius:6px;background:var(--surface-subtle,#F4F2EB)}
`;

/** Offline same-origin PDF.js v6+ continuous scroll canvas renderer + bibliography diff/upload client helpers. */
export const CITATIONS_UI_HELPERS_JS = `
  var PDFJS_URL=${JSON.stringify(OFFLINE_PDFJS_SCRIPT_URL)};
  var PDFJS_WORKER=${JSON.stringify(OFFLINE_PDFJS_WORKER_URL)};
  var pdfLibPromise=null;
  var pdfRenderSeq=0;
  var VSTATUS_ZH={CORRECT:'已核验',MINOR_INCONSISTENCY:'轻微差异',MAJOR_INCONSISTENCY:'重大差异',SKIPPED:'已跳过'};
  function loadPdfLib(){
    if(!pdfLibPromise){
      pdfLibPromise=import(PDFJS_URL).then(function(lib){
        if(lib&&lib.GlobalWorkerOptions)lib.GlobalWorkerOptions.workerSrc=PDFJS_WORKER;
        return lib;
      });
    }
    return pdfLibPromise;
  }
  function apiMutate(body){
    var csrf=(window.__droneSidecarBridge&&window.__droneSidecarBridge.getCsrfToken&&window.__droneSidecarBridge.getCsrfToken())||CSRF_TOKEN;
    return fetch('/api/mutate',{
      method:'POST',credentials:'same-origin',
      headers:{'Content-Type':'application/json','X-Drone-CSRF':csrf,'X-Drone-Instance':INSTANCE_ID},
      body:JSON.stringify(body)
    }).then(function(r){return r.json();});
  }
  function isRefReviewed(ref){
    var refs=state&&state.reviewed&&state.reviewed.references;
    var m=refs&&Object.prototype.hasOwnProperty.call(refs,ref.key)?refs[ref.key]:null;
    return Boolean(m&&(!ref.finding||m.finding===ref.finding));
  }
  function isClaimReviewed(c){
    var k=c.attributedKey||c.id,claims=state&&state.reviewed&&state.reviewed.attributedClaims;
    var m=claims&&Object.prototype.hasOwnProperty.call(claims,k)?claims[k]:null;
    return Boolean(m&&(!c.finding||m.finding===c.finding));
  }
  function toggleReviewed(kind,key,nextVal){
    apiMutate({action:'set_reviewed',kind:kind,key:key,reviewed:nextVal}).then(function(res){if(res&&res.ok&&res.data){state=res.data;renderDynamic();}}).catch(function(){});
  }
  function needsRefPdfUpload(ref){
    if(ref.pdfAvailable)return false;
    var missFull=((state&&state.claims)||[]).some(function(c){
      return (c.citationKey===ref.key&&c.verdict==='unverified')||(Array.isArray(c.referenceVerdicts)&&c.referenceVerdicts.some(function(rv){return rv.refId===ref.key&&rv.verdict==='NO_FULLTEXT';}));
    });
    return missFull||(ref.verificationStatus!=='CORRECT'&&ref.status!=='verified');
  }
  function uploadRefPdf(refId,file){
    if(!file)return;
    if(file.size>10*1024*1024){uploadNotice={refId:refId,error:'PDF 文件超过 10 MiB 上限'};renderDynamic();return;}
    var reader=new FileReader();
    reader.onerror=function(){uploadNotice={refId:refId,error:'读取 PDF 文件失败'};renderDynamic();};
    reader.onload=function(){
      var bytes=new Uint8Array(reader.result);
      var magic=String.fromCharCode(bytes[0]||0,bytes[1]||0,bytes[2]||0,bytes[3]||0,bytes[4]||0);
      if(magic!=='%PDF-'){uploadNotice={refId:refId,error:'仅支持有效 PDF 文件（缺少 %PDF- 头部）'};renderDynamic();return;}
      var bin='';for(var i=0;i<bytes.length;i++)bin+=String.fromCharCode(bytes[i]);
      var csrf=(window.__droneSidecarBridge&&window.__droneSidecarBridge.getCsrfToken&&window.__droneSidecarBridge.getCsrfToken())||CSRF_TOKEN;
      fetch('/api/upload-reference-pdf',{
        method:'POST',credentials:'same-origin',
        headers:{'Content-Type':'application/json','X-Drone-CSRF':csrf,'X-Drone-Instance':INSTANCE_ID},
        body:JSON.stringify({refId:refId,filename:file.name,dataBase64:btoa(bin)})
      }).then(function(r){return r.json();}).then(function(res){
        if(!res||!res.ok){uploadNotice={refId:refId,error:(res&&res.error)||'上传失败'};renderDynamic();return;}
        if(res.data&&res.data.state)state=res.data.state;
        uploadNotice={refId:refId,filePath:res.data&&res.data.filePath,artifactUrl:res.data&&res.data.artifactUrl};
        activePdfSource={kind:'reference',refId:refId,artifactUrl:res.data&&res.data.artifactUrl,filename:file.name};
        renderDynamic();
      }).catch(function(err){uploadNotice={refId:refId,error:String(err&&err.message||err)};renderDynamic();});
    };
    reader.readAsArrayBuffer(file);
  }
  function renderDiffTable(ref){
    var mf=ref.matchedFields;
    if(!mf||typeof mf!=='object')return null;
    var rows=[
      ['标题',ref.title,mf.title],
      ['作者',ref.authors||'',Array.isArray(mf.authors)?mf.authors.join(', '):(mf.authors||'')],
      ['年份',ref.year||'',mf.year!=null?String(mf.year):''],
      ['卷期',ref.venue||'',mf.venue||mf.journal||mf.volume||''],
      ['DOI',ref.doi||'',mf.doi||'']
    ].filter(function(r){return r[1]||r[2];});
    if(!rows.length)return null;
    var tbl=el('table','cit-diff-tbl');
    var hr=el('tr');hr.appendChild(el('th','','字段'));hr.appendChild(el('th','','提取值'));hr.appendChild(el('th','','核验源 ('+(ref.matchedSource||'外部库')+')'));
    tbl.appendChild(hr);
    rows.forEach(function(r){
      var tr=el('tr');
      var diff=String(r[1]).trim().toLowerCase()!==String(r[2]).trim().toLowerCase();
      tr.appendChild(el('td','',r[0]));
      tr.appendChild(el('td',diff?'cit-diff-miss':'',r[1]||'—'));
      tr.appendChild(el('td',diff?'cit-diff-miss':'',r[2]||'—'));
      tbl.appendChild(tr);
    });
    return tbl;
  }
  function renderBibliographyList(ui){
    var refs=(state.references||[]).filter(function(r){
      if(!searchQuery)return true;
      var q=searchQuery.toLowerCase();
      return String(r.title||'').toLowerCase().includes(q)||String(r.key||'').toLowerCase().includes(q)||
        String(r.authors||'').toLowerCase().includes(q)||String(r.doi||'').toLowerCase().includes(q);
    });
    if(!refs.length){ui.list.appendChild(el('div','empty','无匹配参考文献'));return;}
    refs.forEach(function(ref,idx){
      var card=el('div','cit-card'+(ref.key===selectedRefKey?' active':''));
      card.addEventListener('click',function(){selectedRefKey=ref.key;if(ref.pdfAvailable)openPdfSource('reference',ref.key);renderDynamic();});
      var vs=ref.verificationStatus||'SKIPPED';
      var head=el('div','cit-card-head');
      head.appendChild(el('span','cit-ref-idx',formatRefNum(ref.key,idx)));
      head.appendChild(el('span','badge cit-v-'+vs,VSTATUS_ZH[vs]||ref.verificationLabel||vs));
      card.appendChild(head);
      card.appendChild(el('p','',ref.title));
      card.appendChild(el('div','cit-meta',[ref.authors,ref.year,ref.doi].filter(Boolean).join(' · ')||'待补全元数据'));
      if(ref.discrepancies&&ref.discrepancies.length)card.appendChild(el('div','cit-meta','差异：'+ref.discrepancies.join('；')));
      var diffTbl=renderDiffTable(ref);if(diffTbl)card.appendChild(diffTbl);
      var actions=el('div','cit-actions');
      var rev=isRefReviewed(ref);
      var revBtn=el('button','btn-ghost cit-rev-btn'+(rev?' reviewed':''),rev?'✓ 已审阅':'标记已审阅');revBtn.type='button';
      revBtn.addEventListener('click',function(ev){ev.stopPropagation();toggleReviewed('reference',ref.key,!rev);});
      actions.appendChild(revBtn);
      if(ref.pdfAvailable){
        var openBtn=el('button','btn-ghost','查看参考 PDF');openBtn.type='button';
        openBtn.addEventListener('click',function(ev){ev.stopPropagation();openPdfSource('reference',ref.key);});
        actions.appendChild(openBtn);
      }else if(needsRefPdfUpload(ref)){
        var inp=el('input','cit-file-hidden');inp.type='file';inp.accept='.pdf,application/pdf';inp.tabIndex=-1;inp.setAttribute('aria-hidden','true');
        inp.addEventListener('click',function(ev){ev.stopPropagation();});
        inp.addEventListener('change',function(ev){ev.stopPropagation();var f=inp.files&&inp.files[0];inp.value='';if(f)uploadRefPdf(ref.key,f);});
        var upBtn=el('button','btn-ghost cit-upload-btn','上传 PDF');upBtn.type='button';
        upBtn.addEventListener('click',function(ev){ev.stopPropagation();inp.click();});
        actions.appendChild(upBtn);actions.appendChild(inp);
      }
      card.appendChild(actions);ui.list.appendChild(card);
    });
  }
  function paintBoxes(layer,list){
    var first=null,c01=function(v){return Math.max(0,Math.min(1,v));};
    (list||[]).forEach(function(b){
      if(!Array.isArray(b)||b.length<4||!b.slice(0,4).every(Number.isFinite))return;
      var x0=c01(b[0]),y0=c01(b[1]),x1=c01(b[2]),y1=c01(b[3]);
      if(x1<=x0||y1<=y0)return;
      var ov=el('div','cit-bbox-box');
      ov.style.left=(x0*100)+'%';ov.style.top=(y0*100)+'%';
      ov.style.width=((x1-x0)*100)+'%';ov.style.height=((y1-y0)*100)+'%';
      layer.appendChild(ov);if(!first)first=ov;
    });
    return first;
  }
  function renderPdfCanvasPane(host,artifactUrl,targetPage,activeClaim,onLoaded){
    var seq=++pdfRenderSeq;
    var wrap=el('div','cit-pdf-scroll');
    wrap.appendChild(el('div','cit-meta','正在离线加载 PDF…'));
    host.appendChild(wrap);
    loadPdfLib().then(function(lib){
      return lib.getDocument({url:artifactUrl,withCredentials:true}).promise;
    }).then(function(doc){
      if(seq!==pdfRenderSeq)return;
      var scale=Math.max(0.75,Math.min(2.2,(zoomPct||100)/85));
      var totalPages=doc.numPages||1;
      if(typeof onLoaded==='function')onLoaded(totalPages);
      var WIN=20,MAX_PIXELS=36000000;
      var clampedTarget=Math.max(1,Math.min(totalPages,Number(targetPage)||1));
      var renderWindow=function(focusPage){
        if(seq!==pdfRenderSeq)return;
        wrap.textContent='';
        if(activeClaim){
          var strip=el('div','cit-evidence-strip');
          var refTag=activeClaim.citationKey?formatRefNum(activeClaim.citationKey)+' · ':'';
          strip.textContent=refTag+verdictLabel(activeClaim.verdict)+'：'+(activeClaim.evidenceQuote||activeClaim.snippet||activeClaim.claimText);
          wrap.appendChild(strip);
        }
        var startPage=Math.max(1,Math.min(focusPage-2,Math.max(1,totalPages-WIN+1)));
        var endPage=Math.min(totalPages,startPage+WIN-1);
        if(totalPages>WIN){
          var nav=el('div','cit-actions');
          var prevW=el('button','btn-ghost','‹ 前页段');prevW.type='button';prevW.disabled=startPage<=1;
          prevW.addEventListener('click',function(){renderWindow(Math.max(1,startPage-WIN+2));});
          var nextW=el('button','btn-ghost','后页段 ›');nextW.type='button';nextW.disabled=endPage>=totalPages;
          nextW.addEventListener('click',function(){renderWindow(Math.min(totalPages,endPage+3));});
          var jumpInp=el('input');jumpInp.type='number';jumpInp.min='1';jumpInp.max=String(totalPages);jumpInp.value=String(focusPage);jumpInp.style.width='68px';
          var jumpBtn=el('button','btn-ghost','跳转');jumpBtn.type='button';
          jumpBtn.addEventListener('click',function(){var p=Math.max(1,Math.min(totalPages,parseInt(jumpInp.value,10)||1));renderWindow(p);});
          nav.appendChild(prevW);
          nav.appendChild(el('span','badge','第 '+startPage+'–'+endPage+' / '+totalPages+' 页'));
          nav.appendChild(nextW);nav.appendChild(jumpInp);nav.appendChild(jumpBtn);
          wrap.appendChild(nav);
        }
        var order=[focusPage];
        for(var p=startPage;p<=endPage;p++){if(p!==focusPage)order.push(p);}
        var slots=Object.create(null);
        for(var sp=startPage;sp<=endPage;sp++){
          var holder=el('div','cit-pdf-page');holder.dataset.page=String(sp);
          slots[sp]=holder;wrap.appendChild(holder);
        }
        var pixelsUsed=0,scrolledToHit=false;
        var renderAt=function(idx){
          if(seq!==pdfRenderSeq||idx>=order.length)return;
          var pNum=order[idx];
          doc.getPage(pNum).then(function(page){
            if(seq!==pdfRenderSeq)return;
            var vp=page.getViewport({scale:scale});
            var w=Math.ceil(vp.width),h=Math.ceil(vp.height);
            if(idx>0&&pixelsUsed+w*h>MAX_PIXELS)return;
            pixelsUsed+=w*h;
            var box=slots[pNum];if(!box)return;
            var canvas=document.createElement('canvas');canvas.width=w;canvas.height=h;
            box.appendChild(canvas);
            var layer=el('div','cit-bbox-layer');
            var explicit=((activeClaim&&activeClaim.bboxes)||[]).filter(function(b){
              return b&&(!b.page||b.page===pNum)&&Array.isArray(b.box)&&b.box.length===4;
            }).map(function(b){return b.box;});
            var firstHit=paintBoxes(layer,explicit);
            box.appendChild(layer);
            var textDone=(!explicit.length&&activeClaim&&typeof page.getTextContent==='function')
              ?page.getTextContent().then(function(tc){
                if(seq!==pdfRenderSeq)return;
                var hit=paintBoxes(layer,findPdfClaimBoxes(tc&&tc.items,vp,activeClaim));
                if(hit&&!scrolledToHit){scrolledToHit=true;if(typeof hit.scrollIntoView==='function')hit.scrollIntoView({block:'nearest',behavior:'smooth'});}
              }).catch(function(){}):Promise.resolve();
            Promise.all([page.render({canvasContext:canvas.getContext('2d'),viewport:vp}).promise,textDone]).then(function(){
              if(firstHit&&!scrolledToHit){scrolledToHit=true;if(typeof firstHit.scrollIntoView==='function')firstHit.scrollIntoView({block:'nearest',behavior:'smooth'});}
              else if(pNum===focusPage&&!scrolledToHit&&typeof box.scrollIntoView==='function')box.scrollIntoView({block:'nearest',behavior:'smooth'});
              renderAt(idx+1);
            });
          });
        };
        renderAt(0);
      };
      renderWindow(clampedTarget);
    }).catch(function(err){
      if(seq!==pdfRenderSeq)return;
      wrap.textContent='';
      wrap.appendChild(el('div','empty','PDF 渲染失败：'+(err&&err.message?err.message:'请检查文件')));
    });
  }
`;
