export const MOBILE_WEB_VIEWS_JS = `
function renderProjectsView() {
  const root = clearEl(els.viewProjects);
  if (!state.projects.length) {
    root.append(el("div", { className: "empty-card", text: "暂无项目空间" }));
    return;
  }
  for (const proj of state.projects) {
    const card = el("div", { className: "card" });
    const head = el("div", { className: "card-head" });
    head.append(
      el("div", { className: "card-title", text: proj.name || basename(proj.cwd) }),
      el("span", { className: "pill", text: (proj.sessionCount || 0) + " 会话" }),
    );
    card.append(head, el("div", { className: "card-sub mono", text: proj.cwd || "" }));
    const actions = el("div", { className: "btn-row" });
    const enterBtn = el("button", { className: "btn btn-primary", text: "进入 / 新建对话" });
    enterBtn.disabled = state.accessMode !== "collaborate" && !findSessionByCwd(proj.cwd);
    enterBtn.addEventListener("click", () => openProjectSession(proj));
    const filesBtn = el("button", { className: "btn", text: "浏览宿主机文件" });
    filesBtn.addEventListener("click", () => openFileDrawer(proj.cwd));
    actions.append(enterBtn, filesBtn);
    card.append(actions);
    root.append(card);
  }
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
  const seg = el("div", { className: "seg" });
  const notesBtn = el("button", {
    className: "seg-btn" + (state.knowledgeSub === "notes" ? " active" : ""),
    text: "笔记",
  });
  const propCount = state.proposals.length + state.memoryProposals.length;
  const propsBtn = el("button", {
    className: "seg-btn" + (state.knowledgeSub === "proposals" ? " active" : ""),
    text: "待审提案" + (propCount ? " (" + propCount + ")" : ""),
  });
  notesBtn.addEventListener("click", () => { state.knowledgeSub = "notes"; renderKnowledgeView(); });
  propsBtn.addEventListener("click", () => { state.knowledgeSub = "proposals"; renderKnowledgeView(); });
  seg.append(notesBtn, propsBtn);
  root.append(seg);

  if (state.knowledgeSub === "notes") {
    renderKnowledgeNotes(root);
  } else {
    renderKnowledgeProposals(root);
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
  if (state.activeNote) {
    const back = el("button", { className: "btn btn-full", text: "← 返回目录" });
    back.addEventListener("click", () => { state.activeNote = null; renderKnowledgeView(); });
    const card = el("div", { className: "card" });
    card.append(
      el("div", { className: "card-title", text: state.activeNote.title || state.activeNote.path }),
      el("div", { className: "card-sub mono", text: state.activeNote.path || "" }),
      el("pre", { className: "note-body", text: state.activeNote.content || "" }),
    );
    root.append(back, card);
    els.viewKnowledge.scrollTop = 0;
    return;
  }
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
        ? "隐藏内部/隐藏项 (" + hiddenCount + ")"
        : "显示隐藏/内部项 (" + hiddenCount + ")",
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
    row.style.paddingLeft = (14 + depth * 16) + "px";
    const main = el("span", { className: "list-row-main" });
    main.append(
      el("span", { className: "list-row-icon", text: isFolder ? (isExpanded ? "▾" : "▸") : "·" }),
      el("span", { className: "list-row-label", text: node.title || node.path }),
    );
    const meta = el("span", { className: "list-row-meta" });
    if (isFolder) {
      const childCount = Array.isArray(node.children) ? node.children.length : 0;
      meta.append(el("span", { className: "pill", text: String(childCount) }));
      row.addEventListener("click", () => {
        if (state.expandedKnowledgeFolders.has(folderKey)) {
          state.expandedKnowledgeFolders.delete(folderKey);
        } else {
          state.expandedKnowledgeFolders.add(folderKey);
        }
        renderKnowledgeView();
      });
    } else {
      meta.append(el("span", { className: "list-row-chevron", text: "›" }));
      row.addEventListener("click", () => openKnowledgeNote(node.path));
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

function renderKnowledgeProposals(root) {
  const kItems = state.proposals.filter((p) => p.status === "pending");
  const mItems = state.memoryProposals.filter((p) => p.status === "pending");
  if (!kItems.length && !mItems.length) {
    root.append(el("div", { className: "empty-card", text: "暂无待审提案" }));
    return;
  }
  const canEdit = state.accessMode === "collaborate";
  for (const p of kItems) {
    const card = el("div", { className: "card" });
    card.append(
      el("div", { className: "card-title", text: p.title || p.targetPath }),
      el("div", { className: "card-sub mono", text: p.targetPath || "" }),
      el("div", { className: "card-body", text: p.summary || "" }),
    );
    const row = el("div", { className: "btn-row" });
    const acceptProj = el("button", { className: "btn btn-primary", text: "采纳到项目" });
    const acceptGlobal = el("button", { className: "btn", text: "采纳到全局" });
    const rejectBtn = el("button", { className: "btn btn-danger", text: "忽略" });
    acceptProj.disabled = !canEdit;
    acceptGlobal.disabled = !canEdit;
    rejectBtn.disabled = !canEdit;
    acceptProj.addEventListener("click", () => resolveKnowledge(p, "accept", p.sourceProjectCwd));
    acceptGlobal.addEventListener("click", () => resolveKnowledge(p, "accept", undefined));
    rejectBtn.addEventListener("click", () => resolveKnowledge(p, "reject", p.sourceProjectCwd));
    row.append(acceptProj, acceptGlobal, rejectBtn);
    card.append(row);
    root.append(card);
  }
  for (const m of mItems) {
    const card = el("div", { className: "card" });
    card.append(el("div", { className: "card-title", text: "[记忆] " + (m.title || m.id) }));
    const projectLabel = resolveMemoryProposalProjectLabel(m);
    if (projectLabel) {
      card.append(el("div", { className: "card-sub", text: "所属项目：" + projectLabel }));
    }
    card.append(el("div", { className: "card-body", text: m.summary || "" }));
    const row = el("div", { className: "btn-row" });
    const acceptProj = el("button", { className: "btn btn-primary", text: "采纳到项目" });
    const acceptGlobal = el("button", { className: "btn", text: "采纳到全局" });
    const dismissBtn = el("button", { className: "btn btn-danger", text: "忽略" });
    acceptProj.disabled = !canEdit;
    acceptGlobal.disabled = !canEdit;
    dismissBtn.disabled = !canEdit;
    acceptProj.addEventListener("click", () => resolveMemory(m, "accept_project"));
    acceptGlobal.addEventListener("click", () => resolveMemory(m, "accept_global"));
    dismissBtn.addEventListener("click", () => resolveMemory(m, "dismiss"));
    row.append(acceptProj, acceptGlobal, dismissBtn);
    card.append(row);
    root.append(card);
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
    return (proj && proj.name) || basename(cwd);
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
  if (!state.papers.length) {
    root.append(el("div", { className: "empty-card", text: "暂无文献记录" }));
    return;
  }
  for (const paper of state.papers) {
    const card = el("button", { className: "card card-btn" });
    card.append(
      el("div", { className: "card-title", text: paper.title || "未命名文献" }),
      el("div", {
        className: "card-sub",
        text: [paper.authors, paper.journal, paper.year].filter(Boolean).join(" · "),
      }),
    );
    card.addEventListener("click", () => openPaperDetail(paper.id));
    root.append(card);
  }
}

async function openPaperDetail(paperId) {
  try {
    const [paper, ann] = await Promise.all([
      rpc("literature.inspect", [paperId]),
      rpc("literature.listAnnotations", [paperId]).catch(() => []),
    ]);
    state.activePaper = paper;
    state.paperAnnotations = Array.isArray(ann) ? ann : [];
    state.paperQa = [];
    renderLiteratureView();
  } catch (err) {
    showToast(err.message || "读取文献失败");
  }
}

function renderPaperDetail(root, paper) {
  const back = el("button", { className: "btn", text: "← 返回文献列表" });
  back.addEventListener("click", () => { state.activePaper = null; renderLiteratureView(); });
  root.append(back);

  const info = el("div", { className: "card" });
  info.append(
    el("div", { className: "card-title", text: paper.title || "" }),
    el("div", { className: "card-sub", text: [paper.authors, paper.journal, paper.year].filter(Boolean).join(" · ") }),
  );
  if (paper.abstractZh) {
    info.append(el("div", { className: "section-label", text: "中文摘要" }), el("div", { className: "card-body", text: paper.abstractZh }));
  }
  if (paper.abstractEn) {
    info.append(el("div", { className: "section-label", text: "Abstract" }), el("div", { className: "card-body", text: paper.abstractEn }));
  }
  root.append(info);

  const annCard = el("div", { className: "card" });
  annCard.append(el("div", { className: "section-label", text: "标注 (" + state.paperAnnotations.length + ")" }));
  if (!state.paperAnnotations.length) {
    annCard.append(el("div", { className: "card-sub", text: "暂无标注" }));
  } else {
    for (const a of state.paperAnnotations) {
      const item = el("div", { className: "ann-item" });
      item.append(
        el("div", { className: "card-sub", text: "P." + (a.page || "?") + " · " + (a.kind || "note") }),
        el("div", { className: "card-body", text: a.quote || "" }),
      );
      if (a.note) item.append(el("div", { className: "card-sub", text: "批注：" + a.note }));
      annCard.append(item);
    }
  }
  root.append(annCard);

  const qaCard = el("div", { className: "card" });
  qaCard.append(el("div", { className: "section-label", text: "问蜻蜓" }));
  for (const turn of state.paperQa) {
    qaCard.append(el("div", { className: "qa-turn " + turn.role, text: (turn.role === "user" ? "我：" : "蜻蜓：") + turn.text }));
  }
  const askRow = el("div", { className: "ask-row" });
  const input = el("input", { className: "input", type: "text", placeholder: state.accessMode === "collaborate" ? "针对这篇文献提问…" : "只读模式不可提问" });
  const send = el("button", { className: "btn btn-primary", text: "提问" });
  input.disabled = state.accessMode !== "collaborate";
  send.disabled = state.accessMode !== "collaborate";
  send.addEventListener("click", async () => {
    const q = input.value.trim();
    if (!q) return;
    input.value = "";
    state.paperQa.push({ role: "user", text: q });
    renderLiteratureView();
    try {
      const res = await rpc("literature.askAboutPaper", [paper.id, q, { history: state.paperQa.slice(0, -1) }]);
      const answer = typeof res === "string" ? res : (res && (res.answer || res.text)) || JSON.stringify(res);
      state.paperQa.push({ role: "assistant", text: answer });
      renderLiteratureView();
    } catch (err) {
      showToast(err.message || "文献问答失败");
    }
  });
  askRow.append(input, send);
  qaCard.append(askRow);
  root.append(qaCard);
}
`;
