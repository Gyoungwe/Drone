/**
 * The fifteen capability domains (T768 D1) and the rule-layer keywords that place entries and prompts in them.
 *
 * `DOMAIN_TABLE` is copied verbatim from the `domains` list of pi-research-skills'
 * `research-skill-sources.json`, the single owner of domain ids: every upstream skill is classified by it,
 * and `research-workflow/references/domains.md` and skill frontmatter use the same ids. Change the ids there
 * first, then copy them here; `scripts/check-skills.mjs --sources <file>` compares the two.
 *
 * `strong` patterns name a specific research topic (carried over from the host's research-skill topics);
 * a hit is confident enough to hint without a model. `weak` patterns are broad context words: they classify
 * index entries but only produce a low-confidence prompt hint.
 */
export const DOMAIN_TABLE = [
	{ id: "single-cell-omics", label: "单细胞与转录组" },
	{ id: "genomics", label: "基因组与序列进化" },
	{ id: "chem-protein-drug", label: "蛋白、化学与药物" },
	{ id: "stats-ml", label: "统计与机器学习" },
	{ id: "imaging-medical", label: "影像与医学" },
	{ id: "physics-geo-materials", label: "物理、地理与材料" },
	{ id: "data-compute", label: "数据与算力管线" },
	{ id: "figures-presentation", label: "绘图与展示" },
	{ id: "literature-web", label: "文献与联网检索" },
	{ id: "bio-databases", label: "生物数据库" },
	{ id: "writing-review", label: "写作与审稿" },
	{ id: "research-planning", label: "研究规划" },
	{ id: "lab-engineering", label: "实验平台与工程" },
	{ id: "knowledge-base", label: "知识库" },
	{ id: "external-apps", label: "外部应用与 MCP" },
] as const;

type DomainId = (typeof DOMAIN_TABLE)[number]["id"];

interface DomainRules {
	strong: RegExp;
	weak?: RegExp;
}

export interface DomainDefinition extends DomainRules {
	id: string;
	name: string;
}

const RULES: Record<DomainId, DomainRules> = {
	"single-cell-omics": {
		strong:
			/单细胞|single.cell|scrna|scanpy|scvelo|scvi|差异表达|bulk.{0,4}rna|rna.?seq|rna测序|转录组|deseq|空间组学|spatial transcriptom|通路富集|基因集富集|富集分析|\bgsea\b|pathway enrichment/i,
		weak: /transcriptom|表达谱|expression|\bcounts?\b|计数矩阵/i,
	},
	genomics: {
		strong:
			/系统发育|进化树|phylogen|newick|\biq-?tree\b|\braxml\b|变异(?:检测|识别|注释)|variant call|\bvcf\b|\bbam\b|表观(?:遗传|基因组)|甲基化|chip.?seq|atac.?seq|宏基因组|metagenom|microbiome|16s|基因组(?:注释|组装)|genome (?:annotation|assembly)|crispr|sgrna|primer design|引物设计|alphagenome|clinvar|gnomad|\bgtex\b|eqtls?|dbsnp|encode[_-]?ccres?|\bccres?\b|jaspar|unibind|\bucsc\b|phylop|uberon|taxonomy/i,
		weak: /基因组|genom|序列|sequenc|fasta|fastq|blast|比对|alignment|同源|homolog|进化|evolution/i,
	},
	"chem-protein-drug": {
		strong:
			/分子对接|molecular docking|diffdock|分子动力学|molecular dynamics|gromacs|openmm|alphafold|esmfold|结构预测|structure prediction|化学信息|cheminformatics|rdkit|药物发现|drug discovery|蛋白(?:质)?组学?|质谱|代谢组|proteomic|metabolom|mass spectrometry/i,
		weak: /蛋白|protein|分子|molecul|化学|chemi|药物|drug|compound|ligand/i,
	},
	"stats-ml": {
		strong:
			/统计(?:分析|检验|功效)|假设检验|置换检验|零假设|效应量|样本量|功效分析|power analysis|statistical (?:analysis|test|power)|hypothesis test|permutation|null (?:distribution|control)|\bp[- ]?values?\b|\bfdr\b|effect size|anova|t.test|机器学习|machine learning|deep learning|深度学习|时间序列|time.series|生存分析|survival analysis/i,
		weak: /统计|statistic|回归|regression|模型训练|classifier|聚类|cluster|pytorch|scikit|sklearn|bayes/i,
	},
	"imaging-medical": {
		strong:
			/医学影像|medical imag|病理(?:切片|图像)|histopatholog|dicom|\bmri\b|\bct\b.{0,4}(?:扫描|scan)|显微(?:镜)?图像|microscopy|临床试验|clinical trial|电子病历|\behr\b|openfda|fda\s*(?:不良|召回|标签|审批)|open\s*targets|opentargets/i,
		weak: /影像|imaging|医学|medic|临床|clinic|患者|patient|诊断|diagnos/i,
	},
	"physics-geo-materials": {
		strong:
			/材料科学|materials? science|晶体结构|crystal structure|pymatgen|量子(?:计算|化学)|quantum (?:computing|chemistry)|地理信息|\bgis\b|遥感|remote sensing|天文|astronom|气象|climate model/i,
		weak: /物理|physic|材料|material|地理|geo(?:spatial|graph)|天体|astro|气候|climate/i,
	},
	"data-compute": {
		strong:
			/\bnextflow\b|nf-core|snakemake|计算资源|\bgpu\b|\bslurm\b|集群作业|hpc|\bssh\b|远程主机|远程计算|远程运行|服务器|集群|\bdell\b|数据探索|探索性.{0,4}分析|exploratory data|数据清洗|data cleaning|polars|dask|干实验|哪台电脑跑|在哪台.{0,4}跑|落盘.{0,6}(?:跑|运行|执行)|生信计算|(?:跑|进行|做|启动|执行)(?:一遍|一次)?(?:证据)?飞轮|\bevidence[- ]?flywheel\b|数据策展|dataset\s*curat|extract.{0,32}dataset|结构化抽取|provenance/i,
		weak: /管线|pipeline|workflow|数据整理|dataframe|pandas|csv|表格|spreadsheet|算力|compute/i,
	},
	"figures-presentation": {
		strong:
			/科研绘图|论文配图|多面板图|火山图|volcano plot|示意图|流程图|schematic|flow.?chart|graphical abstract|图形摘要|图(?:有点|太)?(?:丑|难看|乱|挤)|配色|字体|排版|重绘图|美化|改好看|出图|改图|幻灯片|\bppt\b|powerpoint|slides?\b|海报|poster|publication.ready (?:plot|figure)|正刊图|图风格|配图风格|配色配方|主图|子图|nature.{0,8}图|cell.{0,8}图|science.{0,8}图|figure\s*\d/i,
		weak: /画图|绘图|图表|plot|chart|figure|可视化|visuali[sz]|热图|heatmap|matplotlib|ggplot|seaborn/i,
	},
	"literature-web": {
		strong:
			/文献检索|检索.{0,24}(?:论文|文献)|(?:查找|查询|搜索|搜|找).{0,16}(?:相关)?(?:论文|文献)|literature search|search.{0,20}(?:papers|literature)|文献综述|系统综述|元分析|literature review|systematic review|meta.analysis|引用核验|参考文献|citation|bibliograph|每日文献|文献订阅|pubmed|arxiv|联网搜索|search the web|web search|openalex|biorxiv|medrxiv|europe\s*pmc|paper[- ]?finder|fulltext|doi\s*核/i,
		weak: /论文|文献|paper|literature|引用|网页|网站|联网|online|https?:\/\/|最新|latest/i,
	},
	"bio-databases": {
		strong:
			/\bncbi\b|uniprot|ensembl|genbank|登录号|accession|\bgget\b|\bpdb\b|interpro|\bkegg\b|reactome|string-?db/i,
		weak: /数据库|database|下载序列|download sequence/i,
	},
	"writing-review": {
		strong:
			/论文写作|写.{0,5}论文|起草.{0,8}(?:摘要|引言|讨论)|manuscript|润色|polish|proofread|学术翻译|审稿|peer review|rebuttal|response to reviewers|统计(?:报告|审查)|数据可用性|data.{0,6}availability|专利|patent/i,
		weak: /写作|撰写|writing|draft|摘要|abstract|引言|introduction|讨论|discussion/i,
	},
	"research-planning": {
		strong:
			/科研选题|研究问题|研究假设|research question|hypothesis generation|scientific brainstorming|实验设计|研究设计|experimental design|research design|基金申请|研究计划书|grant proposal|research proposal/i,
		weak: /选题|规划|计划|plan|方案|idea|假设|hypothes/i,
	},
	"lab-engineering": {
		strong:
			/实验室自动化|lab automation|opentrons|benchling|\beln\b|电子实验记录|lims|protocols?\.io|液体处理|liquid handl/i,
		weak: /实验平台|实验记录|protocol|仪器|instrument|工程|engineering|代码|\bcode\b|git|debug|测试|repo/i,
	},
	"knowledge-base": {
		strong: /知识库|obsidian|vault|zotero|文献库|知识图谱|knowledge (?:base|graph)|wiki/i,
		weak: /笔记|notes?\b|知识|knowledge|记忆|memory/i,
	},
	"external-apps": {
		strong:
			/\bmcp\b|连接器|connector|浏览器|\bbrowser\b|playwright|puppeteer|selenium|\bcomputer\s*use\b|桌面控制|操作桌面(?:应用)?|\bagent[-_]desktop\b|github|gitlab|slack|notion|google drive|飞书|钉钉/i,
		weak: /插件|plugin|外部应用|外部服务|integration/i,
	},
};

export const DOMAINS: readonly DomainDefinition[] = DOMAIN_TABLE.map((domain) => ({
	id: domain.id,
	name: domain.label,
	...RULES[domain.id],
}));

/** Fallback for entries no rule places; listed only when non-empty. */
export const OTHER_DOMAIN: DomainDefinition = { id: "other", name: "其他", strong: /$^/ };

export const DOMAIN_IDS: ReadonlySet<string> = new Set([...DOMAINS, OTHER_DOMAIN].map((domain) => domain.id));

const META_CONVERSATION_PATTERNS = [
	/^(?:我们的?(?:研究)?(?:目的|目标|任务目标)是什么|(?:下一步|接下来)(?:应该)?做什么|你总结一下|总结一下|忘记更新\s*(?:task|任务)(?:了)?(?:是么|是吗|了吗))[？?。！!]?$/iu,
	/^.{1,32}?(?:是什么|是什麼|是什么意思|是什麼意思|什么意思|啥意思|是啥)[？?。]?$/iu,
];

/** Process meta dialogue and generic definition questions should not open an unrelated research domain. */
export function isMetaConversation(text: string): boolean {
	const prompt = text.trim();
	return META_CONVERSATION_PATTERNS.some((pattern) => pattern.test(prompt));
}

export function domainById(id: string): DomainDefinition | undefined {
	return id === OTHER_DOMAIN.id ? OTHER_DOMAIN : DOMAINS.find((domain) => domain.id === id);
}

export * from "./intent-gate.ts";
