export const MOBILE_WEB_PREVIEW_JS = String.raw`
const PREVIEW_KIND_LABELS = {
  markdown: "Markdown",
  code: "代码",
  text: "文本",
  image: "图片",
  pdf: "PDF",
  table: "表格",
  binary: "文件",
};

function fileTypeBadge(name, isDir) {
  if (isDir) return "DIR";
  const m = /\.([a-z0-9]{1,6})$/i.exec(String(name || ""));
  return m ? m[1].toUpperCase().slice(0, 4) : "FILE";
}

function appendInlineMd(parent, text) {
  const tokenRe = /(\`[^\`]+\`|\*\*[^*]+\*\*|\*[^*]+\*|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\))/g;
  let last = 0;
  let m;
  while ((m = tokenRe.exec(text)) !== null) {
    if (m.index > last) parent.append(document.createTextNode(text.slice(last, m.index)));
    const tok = m[0];
    if (tok.startsWith("\`")) {
      parent.append(el("code", { text: tok.slice(1, -1) }));
    } else if (tok.startsWith("**")) {
      parent.append(el("strong", { text: tok.slice(2, -2) }));
    } else if (tok.startsWith("*")) {
      parent.append(el("em", { text: tok.slice(1, -1) }));
    } else if (m[2] && m[3]) {
      const a = el("a", { text: m[2] });
      a.setAttribute("href", m[3]);
      a.setAttribute("target", "_blank");
      a.setAttribute("rel", "noopener noreferrer");
      parent.append(a);
    }
    last = m.index + tok.length;
  }
  if (last < text.length) parent.append(document.createTextNode(text.slice(last)));
}

function renderSafeMarkdown(rawText) {
  const wrap = el("div", { className: "md-view" });
  const lines = String(rawText || "").replace(/\r\n?/g, "\n").split("\n");
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (/^\s*\`\`\`/.test(line)) {
      const buf = [];
      i += 1;
      while (i < lines.length && !/^\s*\`\`\`/.test(lines[i])) { buf.push(lines[i]); i += 1; }
      const pre = el("pre");
      pre.append(el("code", { text: buf.join("\n") }));
      wrap.append(pre);
      i += 1;
      continue;
    }
    const h = /^(#{1,3})\s+(.*)$/.exec(line);
    if (h) {
      const node = el("h" + h[1].length);
      appendInlineMd(node, h[2].trim());
      wrap.append(node);
      i += 1;
      continue;
    }
    if (/^>\s?/.test(line)) {
      const bq = el("blockquote");
      appendInlineMd(bq, line.replace(/^>\s?/, ""));
      wrap.append(bq);
      i += 1;
      continue;
    }
    if (/^\s*[-*+]\s+/.test(line)) {
      const ul = el("ul");
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        const li = el("li");
        appendInlineMd(li, lines[i].replace(/^\s*[-*+]\s+/, ""));
        ul.append(li);
        i += 1;
      }
      wrap.append(ul);
      continue;
    }
    if (/^\s*\d+\.\s+/.test(line)) {
      const ol = el("ol");
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        const li = el("li");
        appendInlineMd(li, lines[i].replace(/^\s*\d+\.\s+/, ""));
        ol.append(li);
        i += 1;
      }
      wrap.append(ol);
      continue;
    }
    if (line.includes("|") && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
      const parseRow = (r) => r.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
      const rows = [parseRow(line)];
      i += 2;
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) {
        rows.push(parseRow(lines[i]));
        i += 1;
      }
      wrap.append(buildTableElement(rows, false));
      continue;
    }
    if (!line.trim()) { i += 1; continue; }
    const p = el("p");
    appendInlineMd(p, line);
    wrap.append(p);
    i += 1;
  }
  return wrap;
}

const ASSET_URL_PREFIX = "/api/mobile-asset/";
  let previewSeq = 0;

function isSafeAssetUrl(url) {
  return typeof url === "string" && url.startsWith(ASSET_URL_PREFIX);
}

function parseDelimitedRows(text, delimiter, maxRows) {
  const rows = [];
  let row = [];
  let cell = "";
  let inQuotes = false;
  const limit = maxRows || 202;
  const src = String(text || "").replace(/\r\n?/g, "\n");
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"' && src[i + 1] === '"') { cell += '"'; i += 1; }
      else if (ch === '"') { inQuotes = false; }
      else { cell += ch; }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell);
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      if (row.some((c) => c.length > 0)) {
        rows.push(row);
        if (rows.length >= limit) return rows;
      }
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    if (row.some((c) => c.length > 0)) rows.push(row);
  }
  return rows;
}

function buildTableElement(rows, showLimitNotice) {
  const maxRows = 200;
  const maxCols = 30;
  const wrap = el("div", { className: "csv-wrap" });
  const table = el("table", { className: "csv-table" });
  const header = (rows[0] || []).slice(0, maxCols);
  if (header.length) {
    const thead = el("thead");
    const tr = el("tr");
    for (const col of header) tr.append(el("th", { text: col }));
    thead.append(tr);
    table.append(thead);
  }
  const tbody = el("tbody");
  const bodyRows = rows.slice(1, maxRows + 1);
  for (const r of bodyRows) {
    const tr = el("tr");
    const limit = Math.max(header.length, Math.min(r.length, maxCols));
    for (let c = 0; c < limit; c += 1) tr.append(el("td", { text: r[c] || "" }));
    tbody.append(tr);
  }
  table.append(tbody);
  wrap.append(table);
  if (showLimitNotice && (rows.length - 1 > maxRows || (rows[0] && rows[0].length > maxCols))) {
    const box = el("div", { className: "btn-stack" });
    box.append(el("div", { className: "card-sub", text: "已截取前 " + maxRows + " 行 / " + maxCols + " 列以保证流畅，完整数据请下载查看。" }), wrap);
    return box;
  }
  return wrap;
}

async function copyPreviewText(text, btnEl, idleLabel) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      if (btnEl) {
        btnEl.textContent = "已复制 ✓";
        btnEl.setAttribute("data-copied", "true");
        setTimeout(() => {
          btnEl.textContent = idleLabel || "复制内容";
          btnEl.removeAttribute("data-copied");
        }, 1600);
      }
      showToast("已复制到剪贴板");
      return;
    }
  } catch {}
  showToast("当前浏览器不支持自动复制");
}

function buildCodePreview(text) {
  const box = el("div", { className: "btn-stack" });
  const bar = el("div", { className: "preview-toolbar" });
  const allLines = String(text || "").replace(/\r\n?/g, "\n").split("\n");
  const maxLines = 1500;
  const shown = allLines.slice(0, maxLines);
  bar.append(el("span", { className: "card-sub mono", text: formatCount(allLines.length) + " 行" + (allLines.length > maxLines ? "（仅展示前 " + formatCount(maxLines) + " 行）" : "") }));
  const copyBtn = el("button", { className: "btn btn-sm", text: "复制内容" });
  copyBtn.addEventListener("click", () => void copyPreviewText(text, copyBtn, copyBtn.textContent));
  bar.append(copyBtn);
  const codeWrap = el("div", { className: "code-wrap" });
  shown.forEach((line, idx) => {
    const row = el("div", { className: "code-line" });
    row.append(el("span", { className: "code-ln", text: String(idx + 1) }), el("span", { className: "code-txt", text: line || " " }));
    codeWrap.append(row);
  });
  box.append(bar, codeWrap);
  return box;
}

async function openFilePreview(filePath, projectCwd) {
  const reqId = (previewSeq += 1);
  const cwd = projectCwd || state.activeProjectCwd || (state.activeSession && state.activeSession.meta && state.activeSession.meta.cwd) || (state.projects[0] && state.projects[0].cwd);
  const initialName = basename(filePath);
  els.fileSheetTitle.textContent = middleTruncateFileName(initialName, 36);
  els.fileSheetTitle.setAttribute("title", initialName);
  els.fileSheetMeta.textContent = "加载中…";
  els.fileSheetDownload.hidden = true;
  const body = clearEl(els.fileSheetBody);
  body.append(el("div", { className: "empty-card", text: "正在获取只读预览…" }));
  els.fileSheet.classList.add("open");
  try {
    const asset = await rpc("mobile.signAsset", [{ path: filePath, projectCwd: cwd }]);
    if (reqId !== previewSeq) return;
    if (!asset || !isSafeAssetUrl(asset.url) || !isSafeAssetUrl(asset.downloadUrl)) {
      throw new Error("无效的签名资源地址");
    }
    const resolvedName = cleanTitle(asset.fileName, basename(filePath));
    els.fileSheetTitle.textContent = middleTruncateFileName(resolvedName, 36);
    els.fileSheetTitle.setAttribute("title", resolvedName);
    els.fileSheetMeta.textContent = formatBytes(asset.sizeBytes) + " · " + (PREVIEW_KIND_LABELS[asset.previewKind] || "文件");
    els.fileSheetDownload.setAttribute("href", asset.downloadUrl);
    els.fileSheetDownload.setAttribute("download", asset.fileName || basename(filePath));
    els.fileSheetDownload.hidden = false;
    clearEl(body);
    if (asset.previewKind === "image") {
      const bar = el("div", { className: "preview-toolbar" });
      bar.append(el("span", { className: "card-sub", text: "轻点图片可切换放大" }));
      const zoomBtn = el("button", { className: "btn btn-sm", text: "放大查看" });
      const stage = el("div", { className: "img-stage" });
      const img = el("img");
      img.setAttribute("src", asset.url);
      img.setAttribute("alt", asset.fileName || "图片预览");
      img.setAttribute("decoding", "async");
      const toggleZoom = () => {
        const zoomed = stage.classList.toggle("zoomed");
        zoomBtn.textContent = zoomed ? "适应屏幕" : "放大查看";
      };
      zoomBtn.addEventListener("click", toggleZoom);
      img.addEventListener("click", toggleZoom);
      bar.append(zoomBtn);
      stage.append(img);
      body.append(bar, stage);
    } else if (asset.previewKind === "pdf") {
      const bar = el("div", { className: "btn-row" });
      const openWin = el("a", { className: "btn btn-sm btn-primary", text: "新窗口打开" });
      openWin.setAttribute("href", asset.url);
      openWin.setAttribute("target", "_blank");
      openWin.setAttribute("rel", "noopener noreferrer");
      const dlBtn = el("a", { className: "btn btn-sm", text: "下载 PDF" });
      dlBtn.setAttribute("href", asset.downloadUrl);
      dlBtn.setAttribute("download", asset.fileName || "document.pdf");
      bar.append(openWin, dlBtn);
      const frame = el("iframe", { className: "pdf-frame" });
      frame.setAttribute("src", asset.url);
      frame.setAttribute("title", asset.fileName || "PDF 预览");
      body.append(bar, frame);
    } else if (asset.previewKind === "markdown" || asset.previewKind === "code" || asset.previewKind === "text" || asset.previewKind === "table") {
      const res = await fetch(asset.url);
      if (reqId !== previewSeq) return;
      if (!res.ok) throw new Error("文件加载失败 (" + res.status + ")");
      const text = await res.text();
      if (reqId !== previewSeq) return;
      if (asset.previewKind === "markdown") {
        const bar = el("div", { className: "preview-toolbar" });
        bar.append(el("span", { className: "card-sub", text: "Markdown 只读预览" }));
        const copyBtn = el("button", { className: "btn btn-sm", text: "复制原文" });
        copyBtn.addEventListener("click", () => void copyPreviewText(text, copyBtn, copyBtn.textContent));
        bar.append(copyBtn);
        body.append(bar, renderSafeMarkdown(text));
      } else if (asset.previewKind === "table") {
        const delim = /\.tsv$/i.test(asset.fileName || "") ? "\t" : ",";
        const rows = parseDelimitedRows(text, delim, 202);
        if (!rows.length) body.append(el("div", { className: "empty-card", text: "表格为空" }));
        else body.append(buildTableElement(rows, true));
      } else {
        body.append(buildCodePreview(text));
      }
    } else {
      const card = el("div", { className: "card" });
      card.append(el("div", { className: "card-title", text: asset.fileName || basename(filePath) }), el("div", { className: "card-sub", text: "该文件类型暂不支持在线预览，请点击右上角下载查看。" }));
      body.append(card);
    }
    body.scrollTop = 0;
  } catch (err) {
    if (reqId !== previewSeq) return;
    clearEl(body);
    els.fileSheetMeta.textContent = "无法预览";
    body.append(el("div", { className: "empty-card", text: (err && err.message) || "文件不可访问或已越界" }));
  }
}
`;
