export const MOBILE_WEB_LITERATURE_JS = String.raw`
function renderLiteratureView() {
  const root = clearEl(els.viewLiterature);
  if (state.activePaper) {
    renderPaperDetail(root, state.activePaper);
    return;
  }
  const search = el("input", {
    className: "input",
    type: "search",
    placeholder: "检索标题、作者或年份…",
  });
  search.setAttribute("enterkeyhint", "search");
  search.setAttribute("autocapitalize", "none");
  search.setAttribute("autocorrect", "off");
  search.setAttribute("spellcheck", "false");
  search.value = state.literatureQuery || "";
  const listWrap = el("div", { className: "btn-stack" });
  const renderList = () => {
    clearEl(listWrap);
    const q = (state.literatureQuery || "").trim().toLowerCase();
    const filtered = state.papers.filter((p) => {
      if (!q) return true;
      return [p.title, p.authors, p.year, p.journal].filter(Boolean).join(" ").toLowerCase().includes(q);
    });
    if (!filtered.length) {
      listWrap.append(el("div", { className: "empty-card", text: q ? "未找到匹配文献" : "暂无文献记录" }));
      return;
    }
    const limit = (state.limits && state.limits.papers) || 80;
    const shown = filtered.slice(0, limit);
    for (const paper of shown) {
      const pTitle = cleanTitle(paper.title, "未命名文献");
      const metaLine = [String(paper.authors || "").trim(), String(paper.year || "").trim()].filter(Boolean).join(" · ");
      const card = el("button", { className: "card card-btn" });
      card.setAttribute("title", pTitle);
      card.append(el("div", { className: "card-title clamp-2", text: pTitle }));
      if (metaLine) card.append(el("div", { className: "card-sub clamp-2", text: metaLine }));
      card.addEventListener("click", () => void openPaperDetail(paper.id));
      listWrap.append(card);
    }
    if (filtered.length > limit) {
      const more = el("button", {
        className: "list-toggle-btn",
        text: "显示更多文献（剩余 " + formatCount(filtered.length - limit) + " 篇）",
      });
      more.addEventListener("click", () => {
        state.limits.papers = limit + 100;
        renderList();
      });
      listWrap.append(more);
    }
  };
  search.addEventListener("input", () => {
    state.literatureQuery = search.value;
    if (state.limits) state.limits.papers = 80;
    renderList();
  });
  renderList();
  root.append(search, listWrap);
}

async function openPaperDetail(paperId) {
  try {
    const paper = await rpc("literature.inspect", [paperId]);
    state.activePaper = paper;
    renderLiteratureView();
  } catch (err) {
    showToast(err.message || "读取文献失败");
  }
}

function renderPaperDetail(root, paper) {
  const back = el("button", { className: "btn btn-full", text: "← 返回文献列表" });
  back.addEventListener("click", () => { state.activePaper = null; renderLiteratureView(); });
  root.append(back);

  const info = el("div", { className: "card" });
  info.append(el("div", { className: "card-title", text: cleanTitle(paper.title, "未命名文献") }));
  const detailMeta = [
    String(paper.authors || "").trim(),
    String(paper.journal || "").trim(),
    String(paper.year || "").trim(),
  ].filter(Boolean).join(" · ");
  if (detailMeta) info.append(el("div", { className: "card-sub", text: detailMeta }));
  const summary = paper.abstractZh || paper.abstractEn || "";
  if (summary) {
    info.append(el("div", { className: "section-label", text: "摘要" }), el("div", { className: "card-body", text: summary }));
  }
  const pdfTarget = paper.pdfPath || paper.filePath || "";
  if (pdfTarget) {
    const openPdf = el("button", { className: "btn btn-primary btn-full", text: "查看 PDF 原文" });
    openPdf.addEventListener("click", () => void openFilePreview(pdfTarget, state.activeProjectCwd));
    info.append(openPdf);
  } else if (paper.pdfUrl && /^https?:\/\//i.test(paper.pdfUrl)) {
    const openLink = el("a", { className: "btn btn-primary btn-full", text: "打开 PDF 链接" });
    openLink.setAttribute("href", paper.pdfUrl);
    openLink.setAttribute("target", "_blank");
    openLink.setAttribute("rel", "noopener noreferrer");
    info.append(openLink);
  }
  root.append(info);
}
`;
