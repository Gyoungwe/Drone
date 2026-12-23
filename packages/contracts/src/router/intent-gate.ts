export type IntentGateCategory =
	| "file_lookup"
	| "status_query"
	| "session_meta_audit"
	| "light_qa"
	| "small_talk";

export interface IntentGateMatch {
	readonly category: IntentGateCategory;
	readonly confidence: number;
	readonly reason: string;
}

const EXPLICIT_SKILL_CMD_RE = /(?:^|\s)\/skill:[A-Za-z0-9._-]+/u;

const SMALL_TALK_RE =
	/^(?:你好|您好|嗨|哈喽|hello|hi|hey|谢谢|多谢|感谢|辛苦了(?:[，,\s]*(?:今天)?先到这里)?|今天先到这里|先到这里|先这样|好的|好吧|ok|okay|收到|明白了?|知道了?|再见|拜拜|晚安|早上好|上午好|下午好|晚上好|bye|thanks|thank you)[！!。.\s]*$/iu;

const STATUS_QUERY_RE =
	/^(?:(?:现在|目前|任务|作业|计算|实验|分析|流程|脚本)?(?:完成了吗|做好了吗|好了吗|跑完了吗|结束了吗|搞定了吗|到哪一步了?|进行到哪(?:一步)?了?|进度(?:怎么样|如何|怎样)?|状态(?:怎么样|如何|怎样)?|还在跑吗|出结果了吗)|swarm.{0,12}(?:哪一步了?|进度|状态|怎么样|好了吗|完成了吗)|(?:done|finished|status)\??)[？?。！!\s]*$/iu;

const FILE_LOOKUP_RE =
	/(?:(?:计划书|方案|报告|文档|文件|脚本|结果|产物|表格|图片|图表|手稿|目录|md|pdf|csv|tsv|xlsx|png|svg|json|py|r)(?:文件|路径)?\s{0,4}.{0,8}(?:在哪(?:里|儿)?|在什么(?:位置|地方)|路径(?:是什么|在哪)?)|(?:给我|发我|告诉我|看一下|查一下|找一下).{0,14}(?:绝对)?路径|\b(?:where\s+is|path\s+(?:of|to))\b.{0,40}(?:file|report|plan|doc|script|output|result|md|pdf|csv|xlsx))/iu;

const FILE_LOOKUP_ACTION_RE =
	/(?:重新生成|重画|重绘|跑一遍|跑一次|分析|改写|修改|撰写|起草|落盘|开始跑|生成|绘制|\b(?:regenerate|replot|run|analy[sz]e|rewrite|edit|draft|write|generate|plot)\b)/iu;

const SESSION_META_AUDIT_RE =
	/(?:盘点|统计|列出|汇总|检查|核查|看看|回顾|自检|审查)(?:一下)?\s{0,4}.{0,18}(?:(?:(?:今天|刚才|本轮|本次|当前|刚刚|这轮|刚才那轮)\s{0,2})?(?:(?:用到了?|用了|调用了?|触发了?|加载了?|走了?)\s{0,2})?(?:(?:哪些|什么)\s{0,2})?(?:路由|领域(?:信息|路由)?|技能|skill|工具|mcp|harness)|(?:路由|领域信息|harness).{0,12}(?:准确|正确|对不对|准不准|合理|怎么样|吗))/iu;

const META_AUDIT_EXECUTION_RE =
	/(?:进行一次|跑一遍|跑一次|启动|执行|飞轮|帮我检索|帮我搜索|帮我查|帮我分析|帮我画|帮我写|用\s{0,4}[A-Za-z0-9_-]+\s{0,4}(?:mcp|工具)\s{0,4}(?:帮我|来|去)?(?:检索|搜索|查|跑|拉取|同步|打开))/iu;

const LIGHT_QA_RE =
	/^(?:.{1,36}?(?:是哪一?篇|哪一?篇(?:最|更)?|哪一?个(?:最|更)|不是.{1,20}(?:即可|就行|就可以|吗|么|了么|了吗)|是不是.{1,20}(?:就行|即可|吗|么)|有什么区别|怎么理解|通常关注什么|p值多少)[？?。！!\s]*$|(?:what|why|who|which)\s+(?:is|are|was|were)\s+.{1,48}\??$)/iu;

const LIGHT_QA_ACTION_RE =
	/(?:帮我(?:跑|做|执行|分析|检索|搜索|撰写|起草|画|绘|重绘|审稿|复核|查)|请(?:跑|做|执行|分析|检索|撰写|起草|画|重绘|审稿|复核)|落盘|开始跑|进行一次飞轮)/iu;

const ZH_NEGATED_CLAUSE_RE =
	/(?:排除|去掉|去除|删除|剔除|不要|不用|无需|不含|不涉及|砍掉|严重缩减|缩减|避免|跳过)[^，,。.；;！!？?\n]{1,24}/gu;

const EN_NEGATED_CLAUSE_RE =
	/\b(?:exclude|excluding|without|omit|omitting|remove|removing|skip|skipping|no|avoid|avoiding)\s+[^,.;!?\n]{1,36}/giu;

const REFERENTIAL_CUE_RE =
	/(?:它|这(?:个|些|里|边|样|次|项|条|篇|份|套)?|那(?:个|些|边|样|次|项|条|篇|份)?|上面|上述|前面|刚才|上一步|下一步|方案[一二三四五1-5]|继续|接着|顺便|再把|另外|保留|沿用|基于此|在此基础上|\b(?:it|this|that|these|those|above|previous|prior|continue|next step|also|keep)\b)/iu;

/**
 * Pre-route no-route fuse (Stage 1 Intent Gate).
 * Runs before domain rules and model routing so file lookups, status checks,
 * session meta-audits, light Q&A, and small talk never open specialist domains.
 */
export function matchIntentGate(text: string): IntentGateMatch | undefined {
	const prompt = text.trim();
	if (!prompt || EXPLICIT_SKILL_CMD_RE.test(prompt)) return undefined;
	if (SMALL_TALK_RE.test(prompt)) {
		return { category: "small_talk", confidence: 0.95, reason: "intent-gate-no-route" };
	}
	if (STATUS_QUERY_RE.test(prompt)) {
		return { category: "status_query", confidence: 0.95, reason: "intent-gate-no-route" };
	}
	if (FILE_LOOKUP_RE.test(prompt) && !FILE_LOOKUP_ACTION_RE.test(prompt)) {
		return { category: "file_lookup", confidence: 0.95, reason: "intent-gate-no-route" };
	}
	if (SESSION_META_AUDIT_RE.test(prompt) && !META_AUDIT_EXECUTION_RE.test(prompt)) {
		return { category: "session_meta_audit", confidence: 0.95, reason: "intent-gate-no-route" };
	}
	if (LIGHT_QA_RE.test(prompt) && !LIGHT_QA_ACTION_RE.test(prompt)) {
		return { category: "light_qa", confidence: 0.95, reason: "intent-gate-no-route" };
	}
	return undefined;
}

/**
 * Strips negated/excluded object phrases solely for routing classification
 * (e.g., "排除湿实验的内容" -> does not trigger `lab-engineering`).
 */
export function stripNegatedClauses(text: string): string {
	return text
		.replaceAll(ZH_NEGATED_CLAUSE_RE, " ")
		.replaceAll(EN_NEGATED_CLAUSE_RE, " ")
		.replaceAll(/[\t ]+/gu, " ")
		.trim();
}

/**
 * Returns true only when the utterance contains an explicit referential or
 * continuation cue that warrants attaching a bounded prior-turn excerpt.
 */
export function hasReferentialCue(text: string): boolean {
	return REFERENTIAL_CUE_RE.test(text);
}
