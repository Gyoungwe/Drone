import type { ComputeSshConfigHost } from "@drone/shared";
import { useEffect, useState } from "react";
import { getPi } from "../../api";

/** 读取本机 `~/.ssh/config` 主机索引（只读，不触碰私钥内容）。 */
export function useSshConfigHosts(): ComputeSshConfigHost[] {
	const [hosts, setHosts] = useState<ComputeSshConfigHost[]>([]);
	useEffect(() => {
		let live = true;
		const pi = getPi();
		if (typeof pi.listSshConfig !== "function") return;
		void pi
			.listSshConfig()
			.then((list) => {
				if (live) setHosts(Array.isArray(list) ? list : []);
			})
			.catch(() => {
				if (live) setHosts([]);
			});
		return () => {
			live = false;
		};
	}, []);
	return hosts;
}
