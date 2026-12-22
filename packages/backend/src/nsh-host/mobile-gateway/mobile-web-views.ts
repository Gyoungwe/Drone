export const MOBILE_WEB_VIEWS_JS = String.raw`
function normalizeMobileCwd(raw) {
  let value = String(raw || "").trim().replace(/\\/g, "/");
  if (!value) return "";
  if (typeof value.normalize === "function") value = value.normalize("NFC");
  if (/^[A-Za-z]:\//.test(value)) {
    value = value.charAt(0).toLowerCase() + value.slice(1);
    return value.length > 3 ? value.replace(/\/+$/, "").toLowerCase() : value.toLowerCase();
  }
  return value.length > 1 ? value.replace(/\/+$/, "") : value;
}

function sameMobileCwd(a, b) {
  const na = normalizeMobileCwd(a);
  const nb = normalizeMobileCwd(b);
  return Boolean(na && nb && na === nb);
}

function renderProjectsView() {
  const root = clearEl(els.viewProjects);
  if (!state.projects.length) {
    root.append(el("div", { className: "empty-card", text: "暂无项目空间" }));
    return;
  }
  const activeCwd = state.activeProjectCwd || state.projects[0].cwd;
  const activeProj = state.projects.find((p) => sameMobileCwd(p.cwd, activeCwd)) || state.projects[0];

  const strip = el("div", { className: "proj-strip" });
  for (const proj of state.projects) {
    const active = sameMobileCwd(proj.cwd, activeProj.cwd);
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
  const enterBtn = el("button", { className: "btn btn-sm btn-primary", text: "查看项目会话" });
  enterBtn.addEventListener("click", () => void openProjectSessions(activeProj));
  const row = el("div", { className: "preview-toolbar" });
  row.append(el("span", { className: "card-sub mono", text: basename(activeProj.cwd) }), enterBtn);
  summary.append(head, row);
  root.append(summary);

  const headSec = el("div", { className: "section-head" });
  headSec.append(el("span", { className: "section-label", text: "宿主机文件（只读）" }));
  root.append(headSec);
  renderProjectFileTree(root);
}

async function openProjectSessions(proj) {
  await selectProjectWorkspace(proj.cwd, "");
  renderSessionDrawer();
  els.sessionSheet.classList.add("open");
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
    const proj = state.projects.find((p) => sameMobileCwd(p.cwd, cwd));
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
`;
