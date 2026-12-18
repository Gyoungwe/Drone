export const MOBILE_WEB_VIEWS_JS = String.raw`
function renderProjectsView() {
  const root = clearEl(els.viewProjects);
  if (!state.projects.length) {
    root.append(el("div", { className: "empty-card", text: "暂无项目空间" }));
    return;
  }
  const activeCwd = state.activeProjectCwd || state.projects[0].cwd;
  const activeProj = state.projects.find((p) => p.cwd === activeCwd) || state.projects[0];

  const strip = el("div", { className: "proj-strip" });
  for (const proj of state.projects) {
    const active = proj.cwd === activeProj.cwd;
    const projTitle = cleanTitle(proj.name, basename(proj.cwd));
    const pill = el("button", {
      className: "proj-pill" + (active ? " active" : ""),
      text: projTitle,
    });
    pill.setAttribute("title", projTitle);
    pill.addEventListener("click", () => void selectProjectWorkspace(proj.cwd, ""));
    strip.append(pill);
  }
  root.append(strip);

  const activeProjTitle = cleanTitle(activeProj.name, basename(activeProj.cwd));
  const summary = el("div", { className: "card" });
  const head = el("div", { className: "card-head" });
  head.append(
    el("div", { className: "card-title", text: activeProjTitle }),
    el("span", { className: "pill", text: formatCount(activeProj.sessionCount) + " 会话" }),
  );
  const enterBtn = el("button", { className: "btn btn-sm btn-primary", text: "进入项目对话" });
  enterBtn.disabled = state.accessMode !== "collaborate" && !findSessionByCwd(activeProj.cwd);
  enterBtn.addEventListener("click", () => void openProjectSession(activeProj));
  const row = el("div", { className: "preview-toolbar" });
  row.append(el("span", { className: "card-sub mono", text: basename(activeProj.cwd) }), enterBtn);
  summary.append(head, row);
  root.append(summary);

  const headSec = el("div", { className: "section-head" });
  headSec.append(el("span", { className: "section-label", text: "宿主机文件（只读）" }));
  root.append(headSec);
  renderProjectFileTree(root);
}

function findSessionByCwd(cwd) {
  return state.sessions.find((s) => s.cwd === cwd);
}

async function openProjectSession(proj) {
  const existing = findSessionByCwd(proj.cwd);
  if (existing) {
    await selectSession(existing.id);
    switchTab("chat");
    return;
  }
  if (state.accessMode !== "collaborate") {
    showToast("当前为只读模式，无法新建会话");
    return;
  }
  try {
    const created = await rpc("sessions.create", [{ cwd: proj.cwd, title: proj.name || "新对话" }]);
    await refreshSessions();
    if (created && created.id) await selectSession(created.id);
    switchTab("chat");
  } catch (err) {
    showToast(err.message || "创建会话失败");
  }
}

function renderKnowledgeView() {
  const root = clearEl(els.viewKnowledge);
  if (state.activeNote) {
    const back = el("button", { className: "btn btn-full", text: "← 返回待审与知识" });
    back.addEventListener("click", () => { state.activeNote = null; renderKnowledgeView(); });
    const card = el("div", { className: "card" });
    card.append(
      el("div", { className: "card-title", text: cleanTitle(state.activeNote.title, basename(state.activeNote.path)) }),
      renderSafeMarkdown(state.activeNote.content || ""),
    );
    root.append(back, card);
    els.viewKnowledge.scrollTop = 0;
    return;
  }

  const perms = Array.from(state.pendingPermissions.values());
  const kItems = state.proposals.filter((p) => p.status === "pending");
  const mItems = state.memoryProposals.filter((p) => p.status === "pending");
  const totalPending = perms.length + kItems.length + mItems.length;

  const pendingHead = el("div", { className: "section-head" });
  pendingHead.append(
    el("span", { className: "section-label", text: "待审批与提案" }),
    el("span", { className: "pill" + (totalPending ? " accent" : ""), text: formatCount(totalPending) }),
  );
  root.append(pendingHead);

  if (!totalPending) {
    root.append(el("div", { className: "empty-card", text: "当前无待审批项" }));
  } else {
    const canEdit = state.accessMode === "collaborate";
    for (const req of perms) root.append(renderPermissionCard(req, canEdit));
    for (const p of kItems) {
      const card = el("div", { className: "card" });
      card.append(el("div", { className: "card-title", text: cleanTitle(p.title, basename(p.targetPath)) }));
      const kSum = String(p.summary || "").trim();
      if (kSum) card.append(el("div", { className: "card-body clamp-2", text: kSum }));
      const row = el("div", { className: "btn-row" });
      const acceptProj = el("button", { className: "btn btn-sm btn-primary", text: "采纳到项目" });
      const acceptGlobal = el("button", { className: "btn btn-sm", text: "采纳到全局" });
      const rejectBtn = el("button", { className: "btn btn-sm btn-danger", text: "忽略" });
      acceptProj.disabled = !canEdit;
      acceptGlobal.disabled = !canEdit;
      rejectBtn.disabled = !canEdit;
      acceptProj.addEventListener("click", () => void resolveKnowledge(p, "accept", p.sourceProjectCwd));
      acceptGlobal.addEventListener("click", () => void resolveKnowledge(p, "accept", undefined));
      rejectBtn.addEventListener("click", () => void resolveKnowledge(p, "reject", p.sourceProjectCwd));
      row.append(acceptProj, acceptGlobal, rejectBtn);
      card.append(row);
      root.append(card);
    }
    for (const m of mItems) {
      const card = el("div", { className: "card" });
      card.append(el("div", { className: "card-title", text: "[记忆] " + cleanTitle(m.title, "待审记忆") }));
      const projectLabel = resolveMemoryProposalProjectLabel(m);
      if (projectLabel) card.append(el("div", { className: "card-sub", text: "所属项目：" + projectLabel }));
      const mSum = String(m.summary || "").trim();
      if (mSum) card.append(el("div", { className: "card-body clamp-2", text: mSum }));
      const row = el("div", { className: "btn-row" });
      const acceptProj = el("button", { className: "btn btn-sm btn-primary", text: "采纳到项目" });
      const acceptGlobal = el("button", { className: "btn btn-sm", text: "采纳到全局" });
      const dismissBtn = el("button", { className: "btn btn-sm btn-danger", text: "忽略" });
      acceptProj.disabled = !canEdit;
      acceptGlobal.disabled = !canEdit;
      dismissBtn.disabled = !canEdit;
      acceptProj.addEventListener("click", () => void resolveMemory(m, "accept_project"));
      acceptGlobal.addEventListener("click", () => void resolveMemory(m, "accept_global"));
      dismissBtn.addEventListener("click", () => void resolveMemory(m, "dismiss"));
      row.append(acceptProj, acceptGlobal, dismissBtn);
      card.append(row);
      root.append(card);
    }
  }

  const notesToggle = el("button", {
    className: "list-toggle-btn",
    text: (state.knowledgeNotesExpanded ? "收起" : "展开") + "知识笔记",
  });
  notesToggle.addEventListener("click", () => {
    state.knowledgeNotesExpanded = !state.knowledgeNotesExpanded;
    renderKnowledgeView();
  });
  root.append(notesToggle);

  if (state.knowledgeNotesExpanded) {
    renderKnowledgeNotes(root);
  }
}

function isHiddenPath(nameOrPath) {
  const raw = String(nameOrPath || "");
  if (!raw) return false;
  const segs = raw.split(/[\\/]+/).filter(Boolean);
  return segs.some((seg) => seg.startsWith(".") || seg === "node_modules" || seg === "__pycache__");
}

function filterKnowledgeNodes(nodes, showHidden) {
  const visible = [];
  let hiddenCount = 0;
  for (const node of nodes || []) {
    const hidden = isHiddenPath(node.path) || isHiddenPath(node.title);
    if (hidden) {
      hiddenCount += 1;
      if (!showHidden) continue;
    }
    if (node.kind === "folder") {
      const childRes = filterKnowledgeNodes(node.children || [], showHidden);
      hiddenCount += childRes.hiddenCount;
      visible.push({ ...node, children: childRes.visible });
    } else {
      visible.push(node);
    }
  }
  return { visible, hiddenCount };
}

function renderKnowledgeNotes(root) {
  if (!state.knowledgeTree.length) {
    root.append(el("div", { className: "empty-card", text: "暂无知识笔记" }));
    return;
  }
  const { visible, hiddenCount } = filterKnowledgeNodes(state.knowledgeTree, state.showHiddenKnowledge);
  if (!visible.length) {
    root.append(el("div", { className: "empty-card", text: "暂无可见知识笔记" }));
  } else {
    const list = el("div", { className: "list" });
    appendKnowledgeNodes(list, visible, 0);
    root.append(list);
  }
  if (hiddenCount > 0) {
    const toggle = el("button", {
      className: "list-toggle-btn",
      text: state.showHiddenKnowledge
        ? "隐藏内部/隐藏项 (" + formatCount(hiddenCount) + ")"
        : "显示隐藏/内部项 (" + formatCount(hiddenCount) + ")",
    });
    toggle.addEventListener("click", () => {
      state.showHiddenKnowledge = !state.showHiddenKnowledge;
      renderKnowledgeView();
    });
    root.append(toggle);
  }
}

function appendKnowledgeNodes(container, nodes, depth) {
  for (const node of nodes || []) {
    const isFolder = node.kind === "folder";
    const folderKey = node.path || node.title || "";
    const isExpanded = isFolder && state.expandedKnowledgeFolders.has(folderKey);
    const row = el("button", { className: "list-row" });
    row.style.paddingLeft = (13 + depth * 14) + "px";
    const main = el("span", { className: "list-row-main" });
    main.append(
      el("span", { className: "list-row-icon" + (isFolder ? " dir" : ""), text: isFolder ? (isExpanded ? "▾" : "▸") : "MD" }),
      el("span", { className: "list-row-label", text: cleanTitle(node.title, basename(node.path)) }),
    );
    row.setAttribute("title", cleanTitle(node.title, basename(node.path)));
    const meta = el("span", { className: "list-row-meta" });
    if (isFolder) {
      const childCount = Array.isArray(node.children) ? node.children.length : 0;
      meta.append(el("span", { className: "pill", text: formatCount(childCount) }));
      row.addEventListener("click", () => {
        if (state.expandedKnowledgeFolders.has(folderKey)) state.expandedKnowledgeFolders.delete(folderKey);
        else state.expandedKnowledgeFolders.add(folderKey);
        renderKnowledgeView();
      });
    } else {
      meta.append(el("span", { className: "list-row-chevron", text: "›" }));
      row.addEventListener("click", () => void openKnowledgeNote(node.path));
    }
    row.append(main, meta);
    container.append(row);
    if (isFolder && isExpanded && node.children && node.children.length) {
      appendKnowledgeNodes(container, node.children, depth + 1);
    }
  }
}

async function openKnowledgeNote(notePath) {
  try {
    state.activeNote = await rpc("knowledge.read", [notePath]);
    renderKnowledgeView();
  } catch (err) {
    showToast(err.message || "读取笔记失败");
  }
}

function resolveMemoryProposalCwd(proposal) {
  if (!proposal || typeof proposal !== "object") return "";
  const direct = proposal.cwd || proposal.projectCwd || proposal.sourceProjectCwd || "";
  if (direct) return String(direct);
  if (proposal.sourcePath) {
    const sess = state.sessions.find((s) => s.id === proposal.sourcePath);
    if (sess && sess.cwd) return String(sess.cwd);
  }
  return "";
}

function resolveMemoryProposalProjectLabel(proposal) {
  const cwd = resolveMemoryProposalCwd(proposal);
  if (cwd) {
    const proj = state.projects.find((p) => p.cwd === cwd);
    return cleanTitle(proj && proj.name, basename(cwd));
  }
  if (proposal && proposal.sourceSessionTitle) return proposal.sourceSessionTitle;
  return "";
}

async function resolveKnowledge(proposal, decision, projectCwd) {
  try {
    const opts = { proposalHash: proposal.proposalHash };
    if (projectCwd) opts.projectCwd = projectCwd;
    await rpc("knowledge.resolveProposal", [proposal.id, decision, opts]);
    await loadKnowledgeData();
    showToast(decision === "accept" ? "已采纳知识提案" : "已忽略知识提案");
  } catch (err) {
    showToast(err.message || "处理提案失败");
  }
}

async function resolveMemory(proposal, action) {
  try {
    const explicitCwd = proposal && (proposal.cwd || proposal.projectCwd || proposal.sourceProjectCwd);
    const args = explicitCwd
      ? [proposal.id, action, { projectCwd: String(explicitCwd) }]
      : [proposal.id, action];
    await rpc("memory.resolveProposal", args);
    await loadKnowledgeData();
    showToast("已更新记忆提案");
  } catch (err) {
    showToast(err.message || "处理记忆提案失败");
  }
}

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
