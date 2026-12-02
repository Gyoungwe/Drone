import { useT } from "../../i18n";

/** 「还没搭」积木：侧栏入口对应的 V2 页面尚未搭建时的占位，说明去向并提示回主页的方法。 */
export function NotBuiltBlock({ name }: { name: string }) {
	const t = useT();
	return (
		<section className="v2-not-built" data-testid="v2-not-built">
			<h2 className="v2-not-built-title">{t("workbench.v2NotBuilt.title", { name })}</h2>
			<p className="v2-not-built-hint">{t("workbench.v2NotBuilt.hint")}</p>
		</section>
	);
}
