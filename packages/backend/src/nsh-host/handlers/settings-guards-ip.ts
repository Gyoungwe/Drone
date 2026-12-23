import { isIP } from "node:net";

const BLOCKED_METADATA_HOSTS = new Set(["metadata.google.internal", "metadata.goog", "instance-data"]);

function parseIpv4IntPart(part: string): number | null {
	if (/^0x[0-9a-f]+$/i.test(part)) return Number.parseInt(part.slice(2), 16);
	if (/^0[0-7]+$/.test(part)) return Number.parseInt(part, 8);
	if (/^\d+$/.test(part)) return Number.parseInt(part, 10);
	return null;
}

/** Parse standard, shortened, decimal, octal, or hex IPv4 literals into 4 octets. */
function parseIpv4Loose(raw: string): [number, number, number, number] | null {
	const parts = raw.split(".");
	if (parts.length < 1 || parts.length > 4) return null;
	const nums: number[] = [];
	for (const p of parts) {
		const n = parseIpv4IntPart(p);
		if (n === null || !Number.isFinite(n) || n < 0) return null;
		nums.push(n);
	}
	const last = nums.at(-1) ?? 0;
	const maxLast = 256 ** (5 - nums.length) - 1;
	if (last > maxLast) return null;
	for (let i = 0; i < nums.length - 1; i += 1) {
		if ((nums[i] ?? 0) > 255) return null;
	}
	let val = last;
	for (let i = 0; i < nums.length - 1; i += 1) {
		val += (nums[i] ?? 0) * 256 ** (3 - i);
	}
	return [(val >>> 24) & 0xff, (val >>> 16) & 0xff, (val >>> 8) & 0xff, val & 0xff];
}

function isPrivateOrReservedIpv4Octets([a, b, c]: [number, number, number, number]): boolean {
	return (
		a === 0 ||
		a === 10 ||
		a === 127 ||
		(a === 100 && b >= 64 && b <= 127) ||
		(a === 169 && b === 254) ||
		(a === 172 && b >= 16 && b <= 31) ||
		(a === 192 && b === 0 && (c === 0 || c === 2)) ||
		(a === 192 && b === 168) ||
		(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
		(a === 203 && b === 0 && c === 113) ||
		a >= 224
	);
}

function isMetadataOrReservedIpv4Octets([a, b, c, d]: [number, number, number, number]): boolean {
	return (
		a === 0 || (a === 169 && b === 254) || (a === 100 && b === 100 && c === 100 && d === 200) || a >= 224
	);
}

/** Expand any valid IPv6 literal (compressed, uncompressed, IPv4-embedded, or zoned) to 8 16-bit groups. */
function expandIpv6(raw: string): number[] | null {
	const stripped = raw.split("%")[0] ?? "";
	if (isIP(stripped) !== 6) return null;
	const halves = stripped.split("::");
	if (halves.length > 2) return null;
	const parseSide = (side: string): number[] | null => {
		if (!side) return [];
		const out: number[] = [];
		for (const token of side.split(":")) {
			if (token.includes(".")) {
				const v4 = parseIpv4Loose(token);
				if (!v4) return null;
				out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
			} else {
				const val = Number.parseInt(token, 16);
				if (Number.isNaN(val) || val < 0 || val > 0xffff) return null;
				out.push(val);
			}
		}
		return out;
	};
	const left = parseSide(halves[0] ?? "");
	const right = halves.length === 2 ? parseSide(halves[1] ?? "") : [];
	if (!left || !right) return null;
	const missing = 8 - left.length - right.length;
	if (missing < 0 || (halves.length === 1 && missing !== 0)) return null;
	return [...left, ...Array<number>(missing).fill(0), ...right];
}

function embeddedIpv4FromIpv6(g: readonly number[]): [number, number, number, number] | null {
	const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = g;
	const tail = (): [number, number, number, number] => [
		(g6 >> 8) & 0xff,
		g6 & 0xff,
		(g7 >> 8) & 0xff,
		g7 & 0xff,
	];
	// ::ffff:0:0/96 (IPv4-mapped), ::ffff:0:0:0/96 (IPv4-translated), ::/96 (IPv4-compatible), 64:ff9b::/96 (NAT64)
	if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) return tail();
	if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) return tail();
	if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && (g6 !== 0 || g7 > 1)) {
		return tail();
	}
	if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return tail();
	// 2002::/16 (6to4)
	if (g0 === 0x2002) return [(g1 >> 8) & 0xff, g1 & 0xff, (g2 >> 8) & 0xff, g2 & 0xff];
	return null;
}

function normalizeHost(rawHostname: string): string {
	const host = rawHostname.trim().toLowerCase().replace(/\.+$/, "");
	return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

/** Strict canonical loopback host check: only `127.0.0.1`, `localhost`, and `[::1]`. */
export function isLoopbackHost(rawHostname: string): boolean {
	const host = rawHostname.trim().toLowerCase();
	const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
	return bare === "127.0.0.1" || bare === "localhost" || bare === "::1";
}

/** True iff both `parsed.hostname` and the raw URL authority match canonical loopback (blocks obfuscated forms). */
export function isLoopbackHttpUrl(rawUrl: string, parsed: URL): boolean {
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
	const authority = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]+)/i.exec(rawUrl.trim())?.[1] ?? "";
	const rawHost = authority.startsWith("[")
		? authority.slice(0, authority.indexOf("]") + 1)
		: (authority.split(":")[0] ?? "");
	return isLoopbackHost(parsed.hostname) && isLoopbackHost(rawHost);
}

/** True for canonical loopback hosts or strict dotted-quad RFC1918 private LAN IPv4 addresses. */
export function isLoopbackOrPrivateLanHost(rawHostname: string): boolean {
	if (isLoopbackHost(rawHostname)) return true;
	const parts = rawHostname.split(".");
	if (parts.length !== 4 || parts.some((p) => !/^(?:0|[1-9]\d{0,2})$/.test(p))) return false;
	const [a = 0, b = 0, c = 0, d = 0] = parts.map(Number);
	return (
		a <= 255 &&
		b <= 255 &&
		c <= 255 &&
		d <= 255 &&
		(a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31))
	);
}

/** True when hostname is an IPv4 or IPv6 literal rather than a DNS domain name. */
export function isIpLiteralHost(rawHostname: string): boolean {
	const bare = normalizeHost(rawHostname);
	return Boolean(bare && (parseIpv4Loose(bare) || expandIpv6(bare)));
}

/** True only for RFC 2544 198.18.0.0/15 or strict IPv4-mapped ::ffff:198.18.0.0/15 (Clash/Surge TUN Fake-IP). */
export function isProxyFakeIpAddress(rawAddr: string): boolean {
	const bare = normalizeHost(rawAddr);
	const v4 = parseIpv4Loose(bare);
	if (v4) return v4[0] === 198 && (v4[1] === 18 || v4[1] === 19);
	const v6 = expandIpv6(bare);
	if (!v6) return false;
	const [g0, g1, g2, g3, g4, g5, g6 = 0] = v6;
	if (g0 !== 0 || g1 !== 0 || g2 !== 0 || g3 !== 0 || g4 !== 0 || g5 !== 0xffff) return false;
	const a = (g6 >> 8) & 0xff;
	const b = g6 & 0xff;
	return a === 198 && (b === 18 || b === 19);
}

/** Reject loopback, link-local, metadata, RFC1918, CGNAT, ULA, and local-domain targets for remote MCP HTTPS URLs. */
export function isBlockedMcpHost(rawHostname: string): boolean {
	const bare = normalizeHost(rawHostname);
	if (!bare) return true;
	if (
		bare === "localhost" ||
		bare.endsWith(".localhost") ||
		bare.endsWith(".local") ||
		bare.endsWith(".internal") ||
		BLOCKED_METADATA_HOSTS.has(bare)
	) {
		return true;
	}
	const v4 = parseIpv4Loose(bare);
	if (v4) return isPrivateOrReservedIpv4Octets(v4);
	const v6 = expandIpv6(bare);
	if (v6) {
		const isAllZero = v6.every((n) => n === 0);
		const isLoopback = v6.slice(0, 7).every((n) => n === 0) && v6[7] === 1;
		if (isAllZero || isLoopback) return true;
		const g0 = v6[0] ?? 0;
		if ((g0 & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
		if ((g0 & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
		if ((g0 & 0xff00) === 0xff00) return true; // ff00::/8 multicast
		if (g0 === 0x0064 && v6[1] === 0xff9b && v6[2] === 1) return true; // 64:ff9b:1::/48 local NAT64
		const embedded = embeddedIpv4FromIpv6(v6);
		if (embedded) return isPrivateOrReservedIpv4Octets(embedded);
		return false;
	}
	return false;
}

/** Reject cloud metadata, link-local, unspecified, and multicast targets for WebDAV while permitting private LANs. */
export function isBlockedWebdavHost(rawHostname: string): boolean {
	const bare = normalizeHost(rawHostname);
	if (!bare) return true;
	if (BLOCKED_METADATA_HOSTS.has(bare)) return true;
	const v4 = parseIpv4Loose(bare);
	if (v4) return isMetadataOrReservedIpv4Octets(v4);
	const v6 = expandIpv6(bare);
	if (v6) {
		if (v6.every((n) => n === 0)) return true; // :: unspecified
		const g0 = v6[0] ?? 0;
		if ((g0 & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
		if ((g0 & 0xff00) === 0xff00) return true; // ff00::/8 multicast
		// AWS IMDSv2 IPv6 fd00:ec2::254
		if (g0 === 0xfd00 && v6[1] === 0x0ec2 && v6.slice(2, 7).every((n) => n === 0) && v6[7] === 0x0254) {
			return true;
		}
		const embedded = embeddedIpv4FromIpv6(v6);
		if (embedded) return isMetadataOrReservedIpv4Octets(embedded);
		return false;
	}
	return false;
}
