import type { ComponentType } from "react";
import App from "../App";
import { AppV2 } from "./AppV2";

/** DRONE_UI=v2 时进入 V2 外壳，其它取值（含未设）保持旧界面。 */
export function selectRootComponent(flag: string | undefined): ComponentType {
	return flag === "v2" ? AppV2 : App;
}
