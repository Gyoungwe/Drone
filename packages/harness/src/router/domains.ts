/**
 * The fifteen capability domains (T768 D1) and the rule-layer keywords that place entries and prompts in them.
 *
 * `strong` patterns name a specific research topic (carried over from the host's research-skill topics);
 * a hit is confident enough to hint without a model. `weak` patterns are broad context words: they classify
 * index entries but only produce a low-confidence prompt hint.
 */
export interface DomainDefinition {
	id: string;
	name: string;
	strong: RegExp;
	weak?: RegExp;
}

export const DOMAINS: readonly DomainDefinition[] = [
	{
		id: "single-cell",
		name: "单细胞与转录组",
		strong:
			/单细胞|single.cell|scrna|scanpy|scvelo|scvi|差异表达|bulk.{0,4}rna|rna.?seq|rna测序|转录组|deseq|空间组学|spatial transcriptom|通路富集|基因集富集|富集分析|\bgsea\b|pathway enrichment/i,
		weak: /transcriptom|表达谱|expression|\bcounts?\b|计数矩阵/i,
	},
	{
		id: "genomics",
		name: "基因组与序列进化",
		strong:
			/系统发育|进化树|phylogen|newick|\biq-?tree\b|\braxml\b|变异(?:检测|识别|注释)|variant call|\bvcf\b|\bbam\b|表观(?:遗传|基因组)|甲基化|chip.?seq|atac.?seq|宏基因组|metagenom|microbiome|16s|基因组(?:注释|组装)|genome (?:annotation|assembly)|crispr|sgrna|primer design|引物设计/i,
		weak: /基因组|genom|序列|sequenc|fasta|fastq|blast|比对|alignment|同源|homolog|进化|evolution/i,
	},
	{
		id: "protein-chem",
		name: "蛋白、化学与药物",
		strong:
			/分子对接|molecular docking|diffdock|分子动力学|molecular dynamics|gromacs|openmm|alphafold|esmfold|结构预测|structure prediction|化学信息|cheminformatics|rdkit|药物发现|drug discovery|蛋白(?:质)?组学?|质谱|代谢组|proteomic|metabolom|mass spectrometry/i,
		weak: /蛋白|protein|分子|molecul|化学|chemi|药物|drug|compound|ligand/i,
	},
	{
		id: "stats-ml",
		name: "统计与机器学习",
		strong:
			/统计(?:分析|检验|功效)|假设检验|效应量|样本量|功效分析|power analysis|statistical (?:analysis|test|power)|hypothesis test|effect size|anova|t.test|机器学习|machine learning|deep learning|深度学习|时间序列|time.series|生存分析|survival analysis/i,
		weak: /统计|statistic|回归|regression|模型训练|classifier|聚类|cluster|pytorch|scikit|sklearn|bayes/i,
	},
	{
		id: "imaging-medical",
		name: "影像与医学",
		strong:
			/医学影像|medical imag|病理(?:切片|图像)|histopatholog|dicom|\bmri\b|\bct\b.{0,4}(?:扫描|scan)|显微(?:镜)?图像|microscopy|临床试验|clinical trial|电子病历|\behr\b/i,
		weak: /影像|imaging|医学|medic|临床|clinic|患者|patient|诊断|diagnos/i,
	},
	{
		id: "physical-geo",
		name: "物理、地理与材料",
		strong:
			/材料科学|materials? science|晶体结构|crystal structure|pymatgen|量子(?:计算|化学)|quantum (?:computing|chemistry)|地理信息|\bgis\b|遥感|remote sensing|天文|astronom|气象|climate model/i,
		weak: /物理|physic|材料|material|地理|geo(?:spatial|graph)|天体|astro|气候|climate/i,
	},
	{
		id: "data-pipeline",
		name: "数据与算力管线",
		strong:
			/\bnextflow\b|nf-core|snakemake|计算资源|\bgpu\b|\bslurm\b|集群作业|hpc|数据探索|探索性.{0,4}分析|exploratory data|数据清洗|data cleaning|polars|dask/i,
		weak: /管线|pipeline|workflow|数据整理|dataframe|pandas|csv|表格|spreadsheet|算力|compute/i,
	},
	{
		id: "figures",
		name: "绘图与展示",
		strong:
			/科研绘图|论文配图|多面板图|火山图|volcano plot|示意图|流程图|schematic|flow.?chart|graphical abstract|图形摘要|幻灯片|\bppt\b|powerpoint|slides?\b|海报|poster|publication.ready (?:plot|figure)/i,
		weak: /画图|绘图|图表|plot|chart|figure|可视化|visuali[sz]|热图|heatmap|matplotlib|ggplot|seaborn/i,
	},
	{
		id: "literature-web",
		name: "文献与联网检索",
		strong:
			/文献检索|检索.{0,24}(?:论文|文献)|(?:查找|查询|搜索|搜|找).{0,16}(?:相关)?(?:论文|文献)|literature search|search.{0,20}(?:papers|literature)|文献综述|系统综述|元分析|literature review|systematic review|meta.analysis|引用核验|参考文献|citation|bibliograph|每日文献|文献订阅|pubmed|arxiv|联网搜索|search the web|web search/i,
		weak: /论文|文献|paper|literature|引用|网页|网站|联网|online|https?:\/\/|最新|latest/i,
	},
	{
		id: "bio-db",
		name: "生物数据库",
		strong:
			/\bncbi\b|uniprot|ensembl|genbank|登录号|accession|\bgget\b|\bpdb\b|interpro|\bkegg\b|reactome|string-?db/i,
		weak: /数据库|database|下载序列|download sequence/i,
	},
	{
		id: "writing-review",
		name: "写作与审稿",
		strong:
			/论文写作|写.{0,5}论文|起草.{0,8}(?:摘要|引言|讨论)|manuscript|润色|polish|proofread|学术翻译|审稿|peer review|rebuttal|response to reviewers|统计(?:报告|审查)|数据可用性|data.{0,6}availability|专利|patent/i,
		weak: /写作|撰写|writing|draft|摘要|abstract|引言|introduction|讨论|discussion/i,
	},
	{
		id: "planning",
		name: "研究规划",
		strong:
			/科研选题|研究问题|研究假设|research question|hypothesis generation|scientific brainstorming|实验设计|研究设计|experimental design|research design|基金申请|研究计划书|grant proposal|research proposal/i,
		weak: /选题|规划|计划|plan|方案|idea|假设|hypothes/i,
	},
	{
		id: "lab-engineering",
		name: "实验平台与工程",
		strong:
			/实验室自动化|lab automation|opentrons|benchling|\beln\b|电子实验记录|lims|protocols?\.io|液体处理|liquid handl/i,
		weak: /实验平台|实验记录|protocol|仪器|instrument|工程|engineering|代码|\bcode\b|git|debug|测试|repo/i,
	},
	{
		id: "knowledge",
		name: "知识库",
		strong: /知识库|obsidian|vault|zotero|文献库|知识图谱|knowledge (?:base|graph)|wiki/i,
		weak: /笔记|notes?\b|知识|knowledge|记忆|memory/i,
	},
	{
		id: "external",
		name: "外部应用与 MCP",
		strong:
			/\bmcp\b|连接器|connector|浏览器|\bbrowser\b|playwright|puppeteer|selenium|github|gitlab|slack|notion|google drive|飞书|钉钉/i,
		weak: /插件|plugin|外部应用|外部服务|integration|\bssh\b|远程主机|服务器/i,
	},
];

/** Fallback for entries no rule places; listed only when non-empty. */
export const OTHER_DOMAIN: DomainDefinition = { id: "other", name: "其他", strong: /$^/ };

export const DOMAIN_IDS: ReadonlySet<string> = new Set([...DOMAINS, OTHER_DOMAIN].map((domain) => domain.id));

export function domainById(id: string): DomainDefinition | undefined {
	return id === OTHER_DOMAIN.id ? OTHER_DOMAIN : DOMAINS.find((domain) => domain.id === id);
}
