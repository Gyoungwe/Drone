import { Placeholder } from "./blocks/Placeholder";
import "./v2.css";

/** V2 外壳：全窗口画布 + 顶部拖动条 + 中央占位。积木放 blocks/ 逐步加。 */
export function AppV2() {
	return (
		<div className="v2-canvas" data-testid="app-v2">
			<div className="v2-drag-bar" />
			<main className="v2-stage">
				<Placeholder text="Drone · V2" />
			</main>
		</div>
	);
}
