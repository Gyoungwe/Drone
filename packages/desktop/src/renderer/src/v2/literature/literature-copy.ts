import { useI18nStore } from "../../i18n";

export interface LiteratureCopy {
	mark: {
		label: string;
		hint: string;
		off: string;
		highlight: string;
		underline: string;
		text: string;
		color: string;
		thickness: string;
		thin: string;
		medium: string;
		thick: string;
		highlightOnTranslate: string;
		textPlaceholder: string;
		addTextNote: string;
		textGuide: string;
		saveNote: string;
		cancel: string;
		deleteNote: string;
		pageNotesTitle: string;
	};
	translate: {
		glyph: string;
		label: string;
		hint: string;
		placementTitle: string;
		inline: string;
		sidebar: string;
		enabled: string;
		disabled: string;
	};
	parallel: {
		glyph: string;
		label: string;
		hint: string;
		originalHeading: string;
		translatedHeading: string;
		hoverTip: string;
		translating: string;
		retranslate: string;
		emptyPage: string;
		progress: (done: number, total: number) => string;
	};
	paper2agent: {
		label: string;
		hint: string;
		prompt: string;
	};
	shelf: {
		filterAll: string;
		filterJournal: string;
		filterBook: string;
		filterSoftware: string;
		filterReview: string;
		filterRecent: string;
		categoryCycleHint: string;
		coverLoading: string;
		coverEditorial: string;
	};
}

const ZH_COPY: LiteratureCopy = {
	mark: {
		label: "标记工具",
		hint: "高亮、下划线（颜色/粗细）与文字批注",
		off: "关闭标记",
		highlight: "高亮",
		underline: "下划线",
		text: "文字批注",
		color: "莫兰迪色板",
		thickness: "线条粗细",
		thin: "细 1px",
		medium: "中 2px",
		thick: "粗 3px",
		highlightOnTranslate: "译后自动高亮原文",
		textPlaceholder: "输入文字批注（支持当前选区或本页笔记）…",
		addTextNote: "添加批注",
		textGuide: "划选正文自动弹出批注框，或直接在下方添加本页批注",
		saveNote: "保存",
		cancel: "取消",
		deleteNote: "删除批注",
		pageNotesTitle: "本页批注",
	},
	translate: {
		glyph: "译",
		label: "划词翻译",
		hint: "开启/关闭划词翻译，可选择在原文旁或右边栏显示译文",
		placementTitle: "译文显示位置",
		inline: "显示在原文旁",
		sidebar: "显示在右边栏",
		enabled: "已开启划词翻译",
		disabled: "已关闭划词翻译",
	},
	parallel: {
		glyph: "全",
		label: "全文 1:1 对照翻译",
		hint: "打开 1:1 双栏对照阅读并自动展开目录，鼠标悬停段落同步高亮",
		originalHeading: "原文",
		translatedHeading: "1:1 译文对照",
		hoverTip: "悬停任意段落，左右原文与译文同步亮起",
		translating: "翻译中…",
		retranslate: "重新翻译",
		emptyPage: "当前页无可提取段落文本",
		progress: (done, total) => `${done} / ${total} 段`,
	},
	paper2agent: {
		label: "Paper2Agent 提问",
		hint: "用 Paper2Agent 围绕当前论文的方法、工具、复现与核心结论提问",
		prompt:
			"请以 Paper2Agent 模式解析当前论文：梳理核心研究问题、方法流程与可用工具/代码线索，并列出最值得复现或追问的关键结论。",
	},
	shelf: {
		filterAll: "全部",
		filterJournal: "期刊论文",
		filterBook: "书籍与专著",
		filterSoftware: "软件与方法",
		filterReview: "综述与文稿",
		filterRecent: "最近阅读",
		categoryCycleHint: "点击切换文献分类",
		coverLoading: "正在渲染首页封面…",
		coverEditorial: "研究文稿",
	},
};

const EN_COPY: LiteratureCopy = {
	mark: {
		label: "Annotate",
		hint: "Highlight, underline (color & weight), and text notes",
		off: "Off",
		highlight: "Highlight",
		underline: "Underline",
		text: "Text Note",
		color: "Morandi Palette",
		thickness: "Line Weight",
		thin: "Thin 1px",
		medium: "Med 2px",
		thick: "Bold 3px",
		highlightOnTranslate: "Auto-highlight on translate",
		textPlaceholder: "Write a text note for the selection or current page…",
		addTextNote: "Add note",
		textGuide: "Select passage to annotate inline, or add a page note below",
		saveNote: "Save",
		cancel: "Cancel",
		deleteNote: "Remove note",
		pageNotesTitle: "Page Annotations",
	},
	translate: {
		glyph: "译",
		label: "Selection Translate",
		hint: "Toggle selection translation; choose inline beside source or right sidebar",
		placementTitle: "Translation placement",
		inline: "Inline beside source",
		sidebar: "Right sidebar",
		enabled: "Selection translate on",
		disabled: "Selection translate off",
	},
	parallel: {
		glyph: "全",
		label: "Full-Text 1:1 Compare",
		hint: "Open 1:1 side-by-side translation with synced hover highlight and outline",
		originalHeading: "Original",
		translatedHeading: "1:1 Translation",
		hoverTip: "Hover any paragraph to highlight its counterpart",
		translating: "Translating…",
		retranslate: "Retranslate",
		emptyPage: "No extractable paragraphs on this page",
		progress: (done, total) => `${done} / ${total}`,
	},
	paper2agent: {
		label: "Paper2Agent",
		hint: "Ask Paper2Agent about this paper's methods, tools, reproducibility, and findings",
		prompt:
			"Analyze this paper in Paper2Agent mode: summarize the research question, methodology/tools pipeline, reproducibility clues, and key findings.",
	},
	shelf: {
		filterAll: "All",
		filterJournal: "Journal",
		filterBook: "Books",
		filterSoftware: "Software & Methods",
		filterReview: "Reviews & Notes",
		filterRecent: "Recent",
		categoryCycleHint: "Click to switch category",
		coverLoading: "Rendering cover…",
		coverEditorial: "Manuscript",
	},
};

export function useLitCopy(): LiteratureCopy {
	const lang = useI18nStore((s) => s.language);
	return lang === "en" ? EN_COPY : ZH_COPY;
}
