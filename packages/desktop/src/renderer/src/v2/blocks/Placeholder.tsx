/** 示例积木：纯展示组件，只收 props，不读 store。 */
export function Placeholder({ text }: { text: string }) {
	return <p className="v2-placeholder">{text}</p>;
}
