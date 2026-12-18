export const MOBILE_WEB_BREAK_UI_JS = String.raw`
const BREAK_UI_MODES = ["demo", "worst", "empty", "one", "huge"];

function resolveBreakUiMode() {
  try {
    const host = (window.location && window.location.hostname) || "";
    const isDevHost =
      Boolean(window.__DRONE_DEV_BREAK_UI__) ||
      host === "127.0.0.1" ||
      host === "localhost" ||
      host === "::1" ||
      host === "[::1]" ||
      (window.location && window.location.protocol === "file:");
    if (!isDevHost) return null;
    const params = new URLSearchParams((window.location && window.location.search) || "");
    const raw = params.get("data");
    if (!raw) return null;
    return BREAK_UI_MODES.includes(raw) ? raw : "demo";
  } catch {
    return null;
  }
}

function buildBreakUiFixtures(mode) {
  if (mode === "empty") {
    return {
      sessions: [],
      sessionDetails: {},
      models: [],
      projects: [],
      files: [],
      knowledgeTree: [],
      notes: {},
      proposals: [],
      memoryProposals: [],
      papers: [],
    };
  }
  if (mode === "one") {
    const s1 = { id: "s-one", title: "J", cwd: "/work/p", messageCount: 1, running: false };
    return {
      sessions: [s1],
      sessionDetails: {
        "s-one": {
          meta: s1,
          messages: [{ id: "m-1", role: "assistant", content: "已完成 1 项核验，详见 results/report.md。" }],
          pendingPermissions: [],
          pendingAsks: [],
        },
      },
      models: [{ id: "claude-sonnet-4-5", provider: "anthropic", label: "Claude Sonnet 4.5" }],
      projects: [{ name: "Jo", cwd: "/work/p", sessionCount: 1 }],
      files: [{ name: "report.md", path: "results/report.md", kind: "file", size: 1 }],
      knowledgeTree: [{ id: "k-1", title: "单条实验记录", path: "notes/one.md", kind: "note" }],
      notes: { "notes/one.md": { title: "单条实验记录", path: "notes/one.md", content: "# 单条记录\n\n仅 1 条数据用于单数与最小布局核验。" } },
      proposals: [{ id: "kp-1", title: "Jo", summary: "1 条待审知识更新。", status: "pending", targetPath: "notes/one.md" }],
      memoryProposals: [],
      papers: [{ id: "lit-1", title: "A", authors: "Jo", year: 2026, journal: "Cell", abstractZh: "单篇文献测试。" }],
    };
  }
  if (mode === "huge") {
    const sessions = Array.from({ length: 1000 }, (_, i) => ({
      id: "s-huge-" + (i + 1),
      title: "大规模队列单细胞整合批次 #" + (i + 1) + " — Aleksandra Wiśniewska-Kowalczyk",
      cwd: "/work/atlas-cohort",
      messageCount: 1284 + i,
      running: i === 0,
    }));
    const files = Array.from({ length: 1050 }, (_, i) => ({
      name: "Q3_scVI_Atlas_Integration_FINAL_(revised)_batch_" + String(i + 1).padStart(4, "0") + "_[approved_by_PI].tsv",
      path: "results/batch_" + (i + 1) + ".tsv",
      kind: i % 25 === 0 ? "dir" : "file",
      size: (i + 1) * 148576,
    }));
    const papers = Array.from({ length: 1020 }, (_, i) => ({
      id: "lit-huge-" + (i + 1),
      title: "Cross-tissue single-cell multi-omic integration benchmark cohort #" + (i + 1),
      authors: "Aleksandra Wiśniewska-Kowalczyk, Đặng Thị Ngọc Hân, 王秀英",
      year: 2020 + (i % 7),
      journal: "Nature Methods",
    }));
    return {
      sessions,
      sessionDetails: {
        "s-huge-1": {
          meta: sessions[0],
          messages: [{ id: "mh-1", role: "assistant", content: "已加载 1,050 个结果文件与 1,020 篇文献记录以压测滚动与渲染帧率。" }],
          pendingPermissions: [],
          pendingAsks: [],
        },
      },
      models: [{ id: "claude-sonnet-4-5", provider: "anthropic", label: "Claude Sonnet 4.5" }],
      projects: [{ name: "千级样本队列 (1,284 成员)", cwd: "/work/atlas-cohort", sessionCount: 1000 }],
      files,
      knowledgeTree: Array.from({ length: 240 }, (_, i) => ({
        id: "kh-" + i,
        title: "队列质控记录 #" + (i + 1),
        path: "vault/note-" + (i + 1) + ".md",
        kind: "note",
      })),
      notes: {},
      proposals: [],
      memoryProposals: [],
      papers,
    };
  }
  if (mode === "worst") {
    const sessions = [
      {
        id: "s-w1",
        title: "Aleksandra Wiśniewska-Kowalczyk — Đặng Thị Ngọc Hân: Benachrichtigungseinstellungen & scVI 跨组织图谱整合",
        cwd: "/Users/bartholomew.fitzgerald/northwind-industries-holdings/lung-gut-atlas-2026-v12",
        messageCount: 1284,
        running: true,
      },
      {
        id: "s-w2",
        title: "bartholomew.fitzgerald@northwind-industries-holdings.example.com",
        cwd: "/work/unbreakable-identifier-9f8e7d6c-5b4a-4c3d-8e2f-1a0b9c8d7e6f",
        messageCount: 1000000,
        running: false,
      },
      { id: "s-w3", title: "J", cwd: "/a", messageCount: 1, running: false },
      { id: "s-w4", title: "   ", cwd: "", messageCount: Number.NaN, running: false },
      { id: "s-w5", title: "👩‍🏽‍💻 Priya · نور الهدى عبد الرحمن · 王秀英", cwd: "/work/rtl-cjk", messageCount: 0, running: false },
    ];
    return {
      sessions,
      sessionDetails: {
        "s-w1": {
          meta: sessions[0],
          messages: [
            {
              id: "mw-1",
              role: "user",
              content:
                "请核对联系人 bartholomew.fitzgerald@northwind-industries-holdings.example.com 提交的链接 https://example.com/workspaces/acme/projects/q3-launch/docs/9f8e7d6c5b4a?tab=comments&filter=unresolved 以及转义字串 \x3cscript>alert(1)\x3c/script> &amp; **literal**",
            },
            {
              id: "mw-2",
              role: "assistant",
              processSteps: [
                { kind: "tool", label: "/scratch/northwind-industries-holdings/9f8e7d6c-5b4a-4c3d-8e2f-1a0b9c8d7e6f/Q3_scVI_Atlas_Integration_FINAL_(revised)_v12_[approved_by_PI].tsv" },
                { kind: "knowledge", label: "Đặng Thị Ngọc Hân — Paramètres de confidentialité et de sécurité" },
              ],
              content:
                "已定位以下共享前缀产物文件：\n/results/Q3_scVI_Atlas_Integration_FINAL_(revised)_v11_[draft].tsv\n/results/Q3_scVI_Atlas_Integration_FINAL_(revised)_v12_[approved_by_PI].tsv\n/results/IMG_20250914_183022_HDR_portrait_edited_edited.png",
            },
          ],
          pendingPermissions: [
            {
              requestId: "perm-w1",
              action: "远程集群执行 · Benachrichtigungseinstellungen",
              subject: "ssh://bartholomew.fitzgerald@northwind-industries-holdings.example.com:2222/scratch/9f8e7d6c-5b4a-4c3d-8e2f-1a0b9c8d7e6f/run_scvi_harmony_benchmark_v12.sh",
            },
            {
              requestId: "perm-w2",
              action: "空白描述缺省字段核验",
              subject: "",
            },
          ],
          pendingAsks: [
            {
              requestId: "ask-w1",
              title: "Paramètres de confidentialité et de sécurité — 批次效应校正策略确认",
              questions: [
                {
                  id: "q-long",
                  prompt: "请选择用于 Aleksandra Wiśniewska-Kowalczyk 与 Đặng Thị Ngọc Hân 队列的整合参数：",
                  multiSelect: true,
                  options: [
                    "scVI (n_latent=30, gene_likelihood=zinb) — 保留 IL17A+ 黏膜稀有亚群并输出 Q3_Board_Deck_FINAL_v12_[approved].pdf",
                    "J",
                    "bartholomew.fitzgerald@northwind-industries-holdings.example.com",
                  ],
                },
              ],
            },
          ],
        },
      },
      models: [
        { id: "custom-long-enterprise-gateway-model-v2026-preview", provider: "northwind-industries-holdings", label: "Northwind Enterprise Claude Sonnet 4.5 (Paramètres de confidentialité)" },
        { id: "j", provider: "x", label: "J" },
      ],
      projects: [
        { name: "Konstantin Oberhauser-Wettstein — 跨洲际多中心临床单细胞队列", cwd: "/Users/bartholomew.fitzgerald/northwind-industries-holdings/lung-gut-atlas-2026-v12", sessionCount: 1284 },
        { name: "Jo", cwd: "/tmp/j", sessionCount: 1 },
        { name: "   ", cwd: "/tmp/untitled-empty-name", sessionCount: -3 },
      ],
      files: [
        { name: "Q3_scVI_Atlas_Integration_FINAL_(revised)_v11_[draft].tsv", path: "results/v11.tsv", kind: "file", size: 1548576000 },
        { name: "Q3_scVI_Atlas_Integration_FINAL_(revised)_v12_[approved_by_PI].tsv", path: "results/v12.tsv", kind: "file", size: 0 },
        { name: "IMG_20250914_183022_HDR_portrait_edited_edited.HEIC", path: "results/img.heic", kind: "file", size: Number.NaN },
        { name: "Benachrichtigungseinstellungen_und_Datenschutzrichtlinien", path: "docs/de", kind: "dir", size: -42 },
        { name: "J", path: "J", kind: "file", size: 1 },
      ],
      knowledgeTree: [
        {
          id: "kf-1",
          title: "Đặng Thị Ngọc Hân — 黏膜免疫参考规范与 Benachrichtigungseinstellungen",
          path: "protocols/vietnamese-german-compound",
          kind: "folder",
          children: [
            { id: "kn-1", title: "bartholomew.fitzgerald@northwind-industries-holdings.example.com", path: "protocols/contact.md", kind: "note" },
            { id: "kn-2", title: "   ", path: "protocols/empty-title.md", kind: "note" },
          ],
        },
      ],
      notes: {
        "protocols/contact.md": {
          title: "bartholomew.fitzgerald@northwind-industries-holdings.example.com",
          path: "protocols/contact.md",
          content: "# 极端长标识符核验\n\nURL: https://example.com/workspaces/acme/projects/q3-launch/docs/9f8e7d6c5b4a?tab=comments&filter=unresolved\n\n'\x3cscript>alert(1)\x3c/script>'",
        },
      },
      proposals: [
        {
          id: "kp-w1",
          title: "Paramètres de confidentialité et de sécurité — Benachrichtigungseinstellungen",
          summary: "包含超长无空格标识符 bartholomew.fitzgerald@northwind-industries-holdings.example.com 与 \x3cscript>alert(1)\x3c/script> 原样文本转义核验，以及多行截断边界测试。",
          status: "pending",
          targetPath: "protocols/contact.md",
        },
      ],
      memoryProposals: [
        {
          id: "mp-w1",
          title: "   ",
          summary: "",
          cwd: "/Users/bartholomew.fitzgerald/northwind-industries-holdings/lung-gut-atlas-2026-v12",
          status: "pending",
        },
      ],
      papers: [
        {
          id: "lit-w1",
          title: "Đặng Thị Ngọc Hân & Aleksandra Wiśniewska-Kowalczyk: Cross-cohort harmonization under Benachrichtigungseinstellungen constraints in 1,284-donor atlases",
          authors: "Aleksandra Wiśniewska-Kowalczyk, Christopher Alexander Montgomery III, Đặng Thị Ngọc Hân, نور الهدى عبد الرحمن, 王秀英",
          year: 2026,
          journal: "Proceedings of the International Consortium on Very-Long-Compound-Biomedical-Informatics-Identifiers",
          abstractZh: "验证超长作者串、混合 RTL/CJK/越南语声调符号及无空格链接 https://example.com/papers/9f8e7d6c-5b4a-4c3d-8e2f-1a0b9c8d7e6f 的排版稳定性。",
          pdfUrl: "https://example.com/papers/Q3_Board_Deck_FINAL_v12.pdf",
        },
        {
          id: "lit-w2",
          title: "   ",
          authors: "",
          year: "",
          journal: "",
          abstractZh: "",
        },
      ],
    };
  }
  // "demo" mode dataset (clean realistic baseline when toggling back from worst-case)
  const demoSess = { id: "s-demo-1", title: "肺肠轴单细胞图谱整合 (scVI)", cwd: "/research/lung-gut-atlas", messageCount: 4, running: false };
  return {
    sessions: [demoSess],
    sessionDetails: {
      "s-demo-1": {
        meta: demoSess,
        messages: [
          { id: "md-1", role: "user", content: "对比 scVI 与 Harmony 在稀有亚群上的保真表现。" },
          { id: "md-2", role: "assistant", content: "已完成基准核验，结果保存在 results/scvi_benchmark.tsv。" },
        ],
        pendingPermissions: [],
        pendingAsks: [],
      },
    },
    models: [{ id: "claude-sonnet-4-5", provider: "anthropic", label: "Claude Sonnet 4.5" }],
    projects: [{ name: "肺肠轴单细胞图谱", cwd: "/research/lung-gut-atlas", sessionCount: 4 }],
    files: [
      { name: "scripts", path: "scripts", kind: "dir", size: 0 },
      { name: "scvi_benchmark.tsv", path: "results/scvi_benchmark.tsv", kind: "file", size: 24576 },
    ],
    knowledgeTree: [{ id: "kd-1", title: "scVI 批次校正规范", path: "notes/scvi.md", kind: "note" }],
    notes: { "notes/scvi.md": { title: "scVI 批次校正规范", path: "notes/scvi.md", content: "# scVI 规范\n\n推荐 `n_latent=30`。" } },
    proposals: [{ id: "kpd-1", title: "补充 cLISI 阈值说明", summary: "记录跨组织整合 cLISI > 0.92 经验阈值。", status: "pending", targetPath: "notes/scvi.md" }],
    memoryProposals: [],
    papers: [{ id: "litd-1", title: "Probabilistic harmonization and annotation of single-cell transcriptomics", authors: "Xu et al.", year: 2021, journal: "Molecular Systems Biology", abstractZh: "提出 scANVI 半监督单细胞整合框架。" }],
  };
}

function mountBreakUiToggle(activeMode, onSelectMode) {
  let bar = document.getElementById("break-ui-dev-toggle");
  if (!bar) {
    bar = document.createElement("div");
    bar.id = "break-ui-dev-toggle";
    bar.className = "break-ui-toggle";
    bar.setAttribute("role", "group");
    bar.setAttribute("aria-label", "Break UI dataset switcher (dev only)");
    document.body.appendChild(bar);
  }
  while (bar.firstChild) bar.removeChild(bar.firstChild);
  const items = [
    ["demo", "Demo data"],
    ["worst", "Worst case"],
    ["empty", "Empty"],
    ["one", "One"],
    ["huge", "1,000 rows"],
  ];
  for (const [id, label] of items) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "break-ui-seg" + (id === activeMode ? " active" : "");
    btn.textContent = label;
    btn.setAttribute("data-break-mode", id);
    btn.setAttribute("aria-pressed", id === activeMode ? "true" : "false");
    btn.addEventListener("click", () => onSelectMode(id));
    bar.appendChild(btn);
  }
}
`;
