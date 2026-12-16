export const MOBILE_WEB_FILES_JS = String.raw`
async function selectProjectWorkspace(cwd, subPath) {
  if (!cwd) return;
  state.activeProjectCwd = cwd;
  state.fileBrowser.cwd = cwd;
  state.fileBrowser.subPath = subPath || "";
  state.fileBrowser.loading = true;
  renderProjectsView();
  try {
    const args = state.fileBrowser.subPath ? [cwd, state.fileBrowser.subPath] : [cwd];
    const entries = await rpc("workspace.listFiles", args);
    state.fileBrowser.entries = Array.isArray(entries) ? entries : [];
  } catch (err) {
    state.fileBrowser.entries = [];
    showToast((err && err.message) || "读取目录失败");
  } finally {
    state.fileBrowser.loading = false;
    renderProjectsView();
  }
}

function renderProjectFileTree(root) {
  const cwd = state.fileBrowser.cwd || state.activeProjectCwd;
  if (!cwd) {
    root.append(el("div", { className: "empty-card", text: "请选择一个项目以浏览宿主机文件" }));
    return;
  }

  const crumb = el("div", { className: "crumb-row" });
  const rootBtn = el("button", { className: "crumb-btn", text: basename(cwd) });
  rootBtn.addEventListener("click", () => void selectProjectWorkspace(cwd, ""));
  crumb.append(rootBtn);

  const parts = state.fileBrowser.subPath ? state.fileBrowser.subPath.split("/").filter(Boolean) : [];
  parts.forEach((seg, idx) => {
    crumb.append(el("span", { className: "crumb-sep", text: "/" }));
    const btn = el("button", { className: "crumb-btn", text: seg });
    const nextSub = parts.slice(0, idx + 1).join("/");
    btn.addEventListener("click", () => void selectProjectWorkspace(cwd, nextSub));
    crumb.append(btn);
  });
  root.append(crumb);

  if (state.fileBrowser.loading) {
    root.append(el("div", { className: "empty-card", text: "正在读取目录…" }));
    return;
  }

  const allEntries = state.fileBrowser.entries || [];
  const hiddenCount = allEntries.filter((entry) => entry && typeof entry.name === "string" && entry.name.startsWith(".")).length;
  const visibleEntries = state.fileBrowser.showHidden
    ? allEntries
    : allEntries.filter((entry) => !(entry && typeof entry.name === "string" && entry.name.startsWith(".")));

  if (!visibleEntries.length) {
    root.append(el("div", { className: "empty-card", text: hiddenCount > 0 ? "当前目录仅含隐藏文件" : "目录为空" }));
  } else {
    const list = el("div", { className: "list" });
    for (const entry of visibleEntries) {
      const isDir = entry.kind === "dir";
      const row = el("button", { className: "list-row" });
      const main = el("span", { className: "list-row-main" });
      main.append(
        el("span", { className: "list-row-icon" + (isDir ? " dir" : ""), text: fileTypeBadge(entry.name, isDir) }),
        el("span", { className: "list-row-label", text: entry.name }),
      );
      const meta = el("span", { className: "list-row-meta" });
      meta.append(
        el("span", { className: "mono", text: isDir ? "目录" : formatBytes(entry.size) }),
        el("span", { className: "list-row-chevron", text: "›" }),
      );
      row.append(main, meta);
      row.addEventListener("click", () => {
        const nextPath = state.fileBrowser.subPath ? state.fileBrowser.subPath + "/" + entry.name : entry.name;
        if (isDir) {
          void selectProjectWorkspace(cwd, nextPath);
        } else {
          void openFilePreview(entry.path || nextPath, cwd);
        }
      });
      list.append(row);
    }
    root.append(list);
  }

  if (hiddenCount > 0) {
    const toggle = el("button", {
      className: "list-toggle-btn",
      text: state.fileBrowser.showHidden
        ? "隐藏 . 开头文件"
        : "显示隐藏文件 (" + hiddenCount + ")",
    });
    toggle.addEventListener("click", () => {
      state.fileBrowser.showHidden = !state.fileBrowser.showHidden;
      renderProjectsView();
    });
    root.append(toggle);
  }
}
`;
