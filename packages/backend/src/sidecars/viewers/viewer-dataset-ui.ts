import { extname } from "node:path";
import { isPrototypeKey } from "../../nsh-host/handlers/settings-guards";
import { NshHostError } from "../../nsh-host/types";
import type { ArtifactAccessRegistry } from "../artifact-access";
import { parseSafeJson, readBoundedFileSync, resolveSafeViewerFileSync } from "./citations-file-loader";
import type { CuratedDatasetViewerEngine } from "./dataset";
import { OFFLINE_PDFJS_SCRIPT_URL, OFFLINE_PDFJS_WORKER_URL } from "./offline-pdfjs-assets";

type Rec = Record<string, unknown>;
const isObj = (v: unknown): v is Rec => Boolean(v && typeof v === "object" && !Array.isArray(v));

function toBoxList(raw: unknown): number[][] {
	if (!Array.isArray(raw)) return [];
	if (raw.length === 4 && raw.every((n) => typeof n === "number" && Number.isFinite(n))) {
		return [raw as number[]];
	}
	return raw.filter(
		(x): x is number[] =>
			Array.isArray(x) && x.length === 4 && x.every((n) => typeof n === "number" && Number.isFinite(n)),
	);
}

function readRawDiskProvenance(
	projectCwd: string | undefined,
	activeDataFile: string | undefined,
	rowId: string,
): Rec | null {
	if (!projectCwd || !activeDataFile) return null;
	const idx = Number.parseInt(rowId.replace(/^row-/u, ""), 10) - 1;
	if (!Number.isInteger(idx) || idx < 0) return null;
	try {
		const res = resolveSafeViewerFileSync([projectCwd], activeDataFile, { allowMissing: true });
		if (!res.exists || !res.canonicalPath) return null;
		const parsed = parseSafeJson(
			readBoundedFileSync(res.canonicalPath, 20 * 1024 * 1024).toString("utf8"),
			activeDataFile,
		);
		const arr = Array.isArray(parsed)
			? parsed
			: isObj(parsed) && Array.isArray(parsed.answer)
				? parsed.answer
				: [];
		const rec = arr[idx];
		if (!isObj(rec)) return null;
		const rawProv = Array.isArray(rec.provenance) ? rec.provenance[0] : rec.provenance;
		return isObj(rawProv) ? rawProv : null;
	} catch {
		return null;
	}
}

function parseDelimitedPreview(text: string, sep: string, targetRow?: number) {
	const lines = text.split(/\r?\n/u).filter((l) => l.length > 0);
	const header = (lines[0] ?? "").split(sep).slice(0, 16);
	const start = targetRow && targetRow > 4 ? Math.max(1, targetRow - 3) : 1;
	const slice = lines.slice(start, start + 12).map((l, i) => ({
		rowNum: start + i + 1,
		cells: l.split(sep).slice(0, 16),
	}));
	return { header, rows: slice };
}

async function loadProvenanceSource(
	projectCwd: string | undefined,
	registry: ArtifactAccessRegistry,
	filePath: string,
	kind: "pdf" | "xml" | "table" | "text",
	tbl: Rec | null,
) {
	if (!projectCwd || !filePath) return { kind };
	const ext = extname(filePath).toLowerCase();
	const res = resolveSafeViewerFileSync([projectCwd], filePath, { allowMissing: true });
	if (!res.exists || !res.canonicalPath) return { kind };
	if (kind === "pdf") {
		const meta = await registry.registerFile({ projectCwd, filePath: res.normalizedPath });
		return { kind, artifactUrl: `/api/artifacts/${meta.artifactId}` };
	}
	if (kind === "xml" || ext === ".txt" || ext === ".md") {
		return { kind, xmlContent: readBoundedFileSync(res.canonicalPath, 48 * 1024).toString("utf8") };
	}
	if (ext === ".csv" || ext === ".tsv") {
		const text = readBoundedFileSync(res.canonicalPath, 128 * 1024).toString("utf8");
		const rIdx = typeof tbl?.row_index === "number" ? tbl.row_index : undefined;
		return {
			kind: "table" as const,
			tablePreview: parseDelimitedPreview(text, ext === ".tsv" ? "\t" : ",", rIdx),
		};
	}
	return { kind };
}

export async function inspectDatasetProvenance(
	dataset: CuratedDatasetViewerEngine,
	registry: ArtifactAccessRegistry,
	projectCwd: string | undefined,
	payload: Readonly<Record<string, unknown>>,
) {
	const st = dataset.getState();
	const [rowId, field] = [
		typeof payload.rowId === "string" ? payload.rowId : "",
		typeof payload.field === "string" ? payload.field.trim() : "",
	];
	const row = st.rows.find((r) => r.id === rowId);
	if (!row) throw new NshHostError("NOT_FOUND", `Dataset row not found: ${rowId}`);
	const safeField = field && !isPrototypeKey(field) ? field : "";
	const dp = readRawDiskProvenance(projectCwd, st.run?.activeDataFile, rowId);
	const fp =
		safeField && dp && isObj(dp.fields) && Object.hasOwn(dp.fields, safeField) && isObj(dp.fields[safeField])
			? (dp.fields[safeField] as Rec)
			: null;
	const src = fp ?? dp;
	const str = (k: string) =>
		typeof src?.[k] === "string" ? (src[k] as string) : typeof dp?.[k] === "string" ? (dp[k] as string) : "";
	const filePath = str("file_path") || row.sourceLink || "";
	const pRaw = src?.page_number ?? src?.page ?? dp?.page_number;
	const pageNumber = typeof pRaw === "number" && pRaw > 0 ? Math.trunc(pRaw) : 1;
	const boxes = [
		...toBoxList(src?.box),
		...toBoxList(src?.rects),
		...toBoxList(dp?.box),
		...toBoxList(dp?.rects),
	];
	const figureBoxes = [...toBoxList(src?.figure_box), ...toBoxList(dp?.figure_box)];
	const tbl = isObj(src?.table_locator)
		? src.table_locator
		: isObj(dp?.table_locator)
			? dp.table_locator
			: null;
	const targetText = str("target_text") || row.evidenceQuote || "";
	const ext = filePath ? extname(filePath).toLowerCase() : "";
	const initKind =
		ext === ".pdf"
			? "pdf"
			: ext === ".xml" || ext === ".html" || ext === ".htm"
				? "xml"
				: tbl || [".xlsx", ".xls", ".csv", ".tsv"].includes(ext)
					? "table"
					: "text";
	const loaded = await loadProvenanceSource(projectCwd, registry, filePath, initKind, tbl);
	const verified = Boolean(boxes.length || figureBoxes.length || tbl?.cell_coordinates || fp || targetText);
	const base = {
		rowId,
		field: safeField || undefined,
		value: safeField && Object.hasOwn(row.values, safeField) ? row.values[safeField] : undefined,
	};
	const meta = { filePath: filePath || undefined, locator: row.locator, pageNumber, boxes, figureBoxes };
	return { ...base, ...meta, targetText, tableLocator: tbl, verified, ...loaded };
}

export const DATASET_UI_EXTRA_STYLES = `
.ds-tabs{display:flex;gap:4px;border-bottom:1px solid var(--canvas-border,#DDD9CE);margin-bottom:10px;overflow-x:auto}
.ds-tab{position:relative;border:none;border-radius:0;background:transparent;padding:8px 14px;font-weight:600;color:var(--canvas-muted,#5A574E);flex:none}
.ds-tab[aria-selected="true"]{color:var(--agys-primary,#2F6655)}
.ds-tab[aria-selected="true"]::after{content:"";position:absolute;inset:auto 0 0;border-block-end:2.5px solid var(--agys-primary,#2F6655)}
.ds-panel{border-top:1px solid var(--canvas-border,#DDD9CE);padding:12px 0;margin-bottom:12px;background:transparent}
.ds-stage-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px;margin-top:10px}
.ds-stage-card{border:1px solid var(--canvas-border,#DDD9CE);border-radius:10px;padding:10px;background:var(--canvas-surface,#FFFFFF)}
.ds-st-complete{border-color:var(--agys-primary,#2F6655)}
.ds-st-running{border-color:#B47422}
.ds-st-error{border-color:#B83B3B}
.ds-col-mgr{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:10px;padding:8px 10px;border-radius:8px;background:var(--surface-subtle,#F4F2EB);border:1px solid var(--canvas-border,#DDD9CE)}
.ds-col-pill{display:inline-flex;align-items:center;gap:4px;padding:2px 6px;border-radius:6px;background:var(--canvas-surface,#FFFFFF);border:1px solid var(--canvas-border,#DDD9CE);font-size:11px}
.ds-pager{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:10px;font-size:12px;color:var(--canvas-muted,#5A574E)}
.ds-prov-card{border-top:2px solid var(--agys-primary,#2F6655);padding:12px 16px;margin-top:12px;background:var(--surface-subtle,#F4F2EB)}
@media (min-width:960px){.ds-stage.has-prov .ds-prov-card{margin-top:0;border-top:1px solid var(--canvas-border,#DDD9CE);border-left:1px solid var(--canvas-border,#DDD9CE);min-height:100%}}
.ds-prov-head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px}
.ds-prov-meta{display:flex;flex-wrap:wrap;align-items:center;gap:6px}
.ds-unver-banner{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px;margin:8px 0;border-radius:8px;background:#F7EFE2;color:#92400E;border:1px solid #DFC28E}
.ds-pdf-stage{position:relative;display:inline-block;margin-top:8px;border:1px solid var(--canvas-border,#DDD9CE);background:#fff}
.ds-pdf-stage canvas{display:block;max-width:100%;height:auto}
.ds-bbox-layer{position:absolute;inset:0;pointer-events:none}
.ds-bbox-box{position:absolute;background:rgba(245,194,107,.38);border:1.5px solid rgba(47,102,85,.82);border-radius:3px;mix-blend-mode:multiply}
.ds-fig-box{position:absolute;background:rgba(47,102,85,.12);border:1.5px dashed var(--agys-primary,#2F6655);border-radius:3px}
.ds-xml-pre{margin:8px 0;padding:10px 12px;border-radius:8px;background:var(--canvas-surface,#FFFFFF);border:1px solid var(--canvas-border,#DDD9CE);overflow:auto;max-height:240px;font:12px/1.55 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre-wrap}
.ds-xml-tag{color:#2F6655;font-weight:600}
.ds-xml-attr{color:#9A6700}
.ds-cell-hit{background:#F7E7C4 !important;font-weight:600;box-shadow:inset 0 0 0 2px var(--agys-primary,#2F6655)}
td.clickable{cursor:pointer}
td.clickable:hover{background:var(--surface-subtle,#F4F2EB)}
`;

export const DATASET_UI_HELPERS_JS = `
  var PDFJS_URL=${JSON.stringify(OFFLINE_PDFJS_SCRIPT_URL)};
  var PDFJS_WORKER=${JSON.stringify(OFFLINE_PDFJS_WORKER_URL)};
  var dsPdfPromise=null;
  function loadDsPdfLib(){
    if(!dsPdfPromise){
      dsPdfPromise=import(PDFJS_URL).then(function(lib){
        if(lib&&lib.GlobalWorkerOptions)lib.GlobalWorkerOptions.workerSrc=PDFJS_WORKER;
        return lib;
      });
    }
    return dsPdfPromise;
  }
  function dsMutate(body){
    return fetch('/api/mutate',{
      method:'POST',credentials:'same-origin',
      headers:{'Content-Type':'application/json','X-Drone-CSRF':getCsrf(),'X-Drone-Instance':INSTANCE_ID},
      body:JSON.stringify(body)
    }).then(function(r){return r.json();});
  }
  function downloadXlsx(){
    if(window.__droneSidecarBridge&&typeof window.__droneSidecarBridge.postToHost==='function'){
      if(window.__droneSidecarBridge.postToHost({type:'sidecar:export_xlsx',instanceId:INSTANCE_ID})===true){
        return;
      }
    }
    fetch('/api/export.xlsx',{credentials:'same-origin',headers:{'X-Drone-Instance':INSTANCE_ID}})
      .then(function(r){if(!r.ok)throw new Error('HTTP '+r.status);return r.blob();})
      .then(function(blob){
        var url=URL.createObjectURL(blob);
        var a=document.createElement('a');a.href=url;a.download='curated-dataset.xlsx';
        document.body.appendChild(a);a.click();a.remove();setTimeout(function(){URL.revokeObjectURL(url);},1000);
      }).catch(function(e){conflictMsg='导出 Excel 失败：'+String(e&&e.message||e);renderBanner();});
  }
  function renderXmlHighlighted(pre,src){
    var parts=String(src||'').slice(0,12000).split(/(<\\/?[A-Za-z0-9_:-]+[^>]*>)/g);
    parts.forEach(function(seg){
      if(seg.startsWith('<')&&seg.endsWith('>')){
        pre.appendChild(el('span','ds-xml-tag',seg));
      }else if(seg){
        pre.appendChild(document.createTextNode(seg));
      }
    });
  }
  function renderPipelineTab(host){
    host.textContent='';
    var live=state&&state.progress&&state.progress.live;
    var box=el('div','ds-panel');
    var head=el('div','toolbar');
    head.appendChild(el('strong','','实时策展管线'));
    head.appendChild(el('span','badge',(live&&live.chip)||String(state.progress.status||'idle')));
    if(state.run&&state.run.message)head.appendChild(el('span','',state.run.message));
    box.appendChild(head);
    var stages=(live&&live.stages)||[
      {name:'Search',key:'search',status:'pending'},{name:'Retrieve',key:'retrieve',status:'pending'},
      {name:'Extract',key:'extract',status:'pending'},{name:'Validate',key:'validate',status:'pending'}
    ];
    var grid=el('div','ds-stage-grid');
    stages.forEach(function(st){
      var c=el('div','ds-stage-card ds-st-'+st.status);
      c.appendChild(el('strong','',st.name));
      c.appendChild(el('div','', '状态：'+st.status));
      if(st.done!=null||st.total!=null){
        c.appendChild(el('div','badge',String(st.done??0)+' / '+String(st.total??'—')+(st.unit?' '+st.unit:'')));
      }
      grid.appendChild(c);
    });
    box.appendChild(grid);
    if(live&&live.counts){
      var cnt=live.counts;
      box.appendChild(el('div','','论文总数: '+cnt.papersTotal+' · 已下载: '+cnt.retrievedPapers+' · 已抽取: '+cnt.extractedPapers+' · 行数: '+cnt.rows+' · 溯源覆盖: '+cnt.verifiedPercent+'%'));
    }
    host.appendChild(box);
  }
  function renderPapersTab(host){
    host.textContent='';
    var map=Object.create(null);
    (state.rows||[]).forEach(function(r){
      var key=r.sourceLink||String((r.values&&(r.values.paper_id||r.values.doi||r.values.source))||'未归属论文');
      if(!map[key])map[key]={key:key,count:0,sampleRowId:r.id};
      map[key].count+=1;
    });
    var list=Object.keys(map).map(function(k){return map[k];});
    if(!list.length){host.appendChild(el('div','empty','暂无论文统计记录'));return;}
    var wrap=el('div','table-wrap');var tbl=el('table');
    var hr=el('tr');hr.appendChild(el('th','','论文 / 来源文件'));hr.appendChild(el('th','ds-num','提取条数'));hr.appendChild(el('th','','溯源'));
    var thead=el('thead');thead.appendChild(hr);tbl.appendChild(thead);
    var tbody=el('tbody');
    list.forEach(function(item){
      var tr=el('tr');
      tr.appendChild(el('td','',item.key));
      tr.appendChild(el('td','ds-num',String(item.count)));
      var td=el('td');
      var b=el('button','ds-ghost-btn','查看原位溯源');b.type='button';
      b.addEventListener('click',function(){activeTab='table';openProvenance(item.sampleRowId,'');render();});
      td.appendChild(b);tr.appendChild(td);tbody.appendChild(tr);
    });
    tbl.appendChild(tbody);wrap.appendChild(tbl);host.appendChild(wrap);
  }
  function renderProvenanceModal(host){
    host.textContent='';
    if(!provState)return;
    var card=el('aside','ds-prov-card');card.setAttribute('aria-label','证据溯源面板');
    var top=el('div','ds-prov-head');
    var meta=el('div','ds-prov-meta');
    meta.appendChild(el('strong','','证据溯源 · '+(provState.field?colLabel(provState.field):provState.rowId)));
    if(provState.value!==undefined&&provState.value!==null&&provState.value!==''){
      meta.appendChild(el('span','badge',String(provState.value)));
    }
    if(provState.filePath)meta.appendChild(el('span','badge',provState.filePath));
    if(provState.locator)meta.appendChild(el('span','badge',provState.locator));
    top.appendChild(meta);
    var ctrls=el('div','ds-prov-meta');
    if(provState.kind==='pdf'){
      var tPdf=el('button','ds-ghost-btn'+(provMode==='pdf'?' attn':''),'PDF');tPdf.type='button';
      tPdf.addEventListener('click',function(){provMode='pdf';renderProvenanceModal(host);});
      var tTxt=el('button','ds-ghost-btn'+(provMode==='text'?' attn':''),'原文');tTxt.type='button';
      tTxt.addEventListener('click',function(){provMode='text';renderProvenanceModal(host);});
      ctrls.appendChild(tPdf);ctrls.appendChild(tTxt);
    }
    var closeBtn=el('button','ds-ghost-btn','关闭');closeBtn.type='button';
    closeBtn.addEventListener('click',clearProvenance);
    ctrls.appendChild(closeBtn);top.appendChild(ctrls);card.appendChild(top);
    if(!provState.verified){
      var warn=el('div','ds-unver-banner');
      warn.appendChild(el('span','','该条目尚未完成确定性原位溯源验证'));
      var vb=el('button','primary','发送核验请求 (Verify sources)');vb.type='button';
      vb.addEventListener('click',function(){
        if(window.__droneSidecarBridge)window.__droneSidecarBridge.sendReview({
          reviewSnippet:'Verify sources for row '+provState.rowId+(provState.field?' ('+provState.field+')':''),
          locator:provState.locator||('row:'+provState.rowId),viewId:'dataset',recordId:provState.rowId,sourceId:provState.filePath
        });
      });
      warn.appendChild(vb);card.appendChild(warn);
    }
    if(provState.kind==='pdf'&&provMode==='pdf'&&provState.artifactUrl){
      var stg=el('div','ds-pdf-stage');
      var cvs=document.createElement('canvas');stg.appendChild(cvs);
      var layer=el('div','ds-bbox-layer');stg.appendChild(layer);card.appendChild(stg);
      loadDsPdfLib().then(function(lib){return lib.getDocument({url:provState.artifactUrl,withCredentials:true}).promise;})
        .then(function(doc){return doc.getPage(Math.min(provState.pageNumber||1,doc.numPages));})
        .then(function(page){
          var vp=page.getViewport({scale:1.25});cvs.width=Math.ceil(vp.width);cvs.height=Math.ceil(vp.height);
          (provState.boxes||[]).forEach(function(b){
            var d=el('div','ds-bbox-box');d.style.left=(b[0]*100)+'%';d.style.top=(b[1]*100)+'%';d.style.width=((b[2]-b[0])*100)+'%';d.style.height=((b[3]-b[1])*100)+'%';layer.appendChild(d);
          });
          (provState.figureBoxes||[]).forEach(function(b){
            var d=el('div','ds-fig-box');d.style.left=(b[0]*100)+'%';d.style.top=(b[1]*100)+'%';d.style.width=((b[2]-b[0])*100)+'%';d.style.height=((b[3]-b[1])*100)+'%';layer.appendChild(d);
          });
          return page.render({canvasContext:cvs.getContext('2d'),viewport:vp}).promise;
        }).catch(function(){stg.textContent='PDF 离线预览不可用，可切换原文模式查看引文';});
    }else if(provState.kind==='xml'&&provState.xmlContent){
      var pre=el('pre','ds-xml-pre');renderXmlHighlighted(pre,provState.xmlContent);card.appendChild(pre);
    }else if(provState.kind==='table'){
      var tl=provState.tableLocator||{};
      card.appendChild(el('div','badge','表格定位: '+(tl.sheet_name||'Sheet1')+' · 行 '+String(tl.row_index??'—')+' · 单元格 '+String(tl.cell_coordinates||'—')));
      if(provState.tablePreview&&provState.tablePreview.rows){
        var tw=el('div','table-wrap');var tb=el('table');
        var hr=el('tr');hr.appendChild(el('th','','#'));
        (provState.tablePreview.header||[]).forEach(function(h){hr.appendChild(el('th','',h));});
        tb.appendChild(hr);
        provState.tablePreview.rows.forEach(function(rw){
          var tr=el('tr');tr.appendChild(el('td','',String(rw.rowNum)));
          rw.cells.forEach(function(c,ci){
            var coord=String.fromCharCode(65+(ci%26))+rw.rowNum;
            var hit=tl.cell_coordinates&&String(tl.cell_coordinates).toUpperCase()===coord;
            tr.appendChild(el('td',hit?'ds-cell-hit':'',c));
          });
          tb.appendChild(tr);
        });
        tw.appendChild(tb);card.appendChild(tw);
      }
    }
    if(provState.targetText){
      card.appendChild(el('div','ds-xml-pre','原位引文：'+provState.targetText));
    }
    host.appendChild(card);
  }
`;
