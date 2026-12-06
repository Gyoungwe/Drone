import { type NetworkInterfaceInfo, networkInterfaces } from "node:os";
import type { MobileLinkChannels, MobileLinkUrls } from "@drone/shared";

function isTailscaleCgnat(ip: string): boolean {
	const parts = ip.split(".").map(Number);
	return parts.length === 4 && parts[0] === 100 && (parts[1] ?? -1) >= 64 && (parts[1] ?? 256) <= 127;
}

function isEasyTierIp(ip: string, ifaceName: string): boolean {
	if (ip.startsWith("10.126.")) return true;
	return /^(?:utun|tun|et|easytier)/i.test(ifaceName) && ip.startsWith("10.");
}

function isPrivateLanIp(ip: string): boolean {
	if (ip.startsWith("192.168.")) return true;
	if (ip.startsWith("10.")) return true;
	const parts = ip.split(".").map(Number);
	return parts.length === 4 && parts[0] === 172 && (parts[1] ?? -1) >= 16 && (parts[1] ?? 256) <= 31;
}

/** 枚举本机 loopback / LAN IPv4 / EasyTier & Tailscale 隧道地址。 */
export function discoverMobileUrls(
	port: number,
	ifaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces(),
): MobileLinkUrls {
	const lanSet = new Set<string>();
	const tunnelSet = new Set<string>();
	for (const [name, entries] of Object.entries(ifaces)) {
		if (!entries) continue;
		for (const entry of entries) {
			if (entry.family !== "IPv4" || entry.internal) continue;
			const ip = entry.address;
			if (!ip || ip.startsWith("169.254.")) continue;
			const origin = `http://${ip}:${port}`;
			if (isTailscaleCgnat(ip) || isEasyTierIp(ip, name)) {
				tunnelSet.add(origin);
			} else if (isPrivateLanIp(ip)) {
				lanSet.add(origin);
			}
		}
	}
	return {
		lan: [...lanSet],
		tunnel: [...tunnelSet],
		loopback: `http://127.0.0.1:${port}`,
	};
}

/** 按通道开关挑选最适合写入二维码的配对原点：优先隧道/EasyTier，次选局域网，最后 loopback。 */
export function pickPreferredOrigin(urls: MobileLinkUrls, channels: MobileLinkChannels): string {
	if (channels.tailscale && urls.tunnel[0]) return urls.tunnel[0];
	if (channels.lan && urls.lan[0]) return urls.lan[0];
	return urls.loopback;
}

export function resolveBindHost(channels: MobileLinkChannels): string {
	return channels.lan || channels.tailscale || channels.cloudflareTunnel ? "0.0.0.0" : "127.0.0.1";
}

function normalizeRemoteIp(remoteAddress: string | undefined): string {
	if (!remoteAddress) return "";
	return remoteAddress.startsWith("::ffff:") ? remoteAddress.slice("::ffff:".length) : remoteAddress;
}

/** 实时核验来访客户端 IP 是否符合当前启用的网卡暴露通道（回环始终放行，关闭 LAN / 隧道即刻拦截）。 */
export function isRemoteIpAllowed(remoteAddress: string | undefined, channels: MobileLinkChannels): boolean {
	const ip = normalizeRemoteIp(remoteAddress);
	if (!ip || ip === "::1" || ip.startsWith("127.")) return true;
	if (isTailscaleCgnat(ip) || ip.startsWith("10.126.")) return channels.tailscale;
	if (isPrivateLanIp(ip)) return channels.lan;
	return channels.lan || channels.tailscale || channels.cloudflareTunnel;
}
