function sanitizeNotificationUrl(rawUrl) {
	const fallback = new URL("/", self.location.origin).toString();
	if (
		typeof rawUrl !== "string" ||
		!rawUrl.startsWith("/") ||
		rawUrl.startsWith("//") ||
		rawUrl.startsWith("/\\")
	) {
		return fallback;
	}
	try {
		const resolved = new URL(rawUrl, self.location.origin);
		if (resolved.origin !== self.location.origin) return fallback;
		return resolved.toString();
	} catch {
		return fallback;
	}
}

self.addEventListener("install", () => {
	self.skipWaiting();
});

self.addEventListener("activate", (event) => {
	event.waitUntil(self.clients.claim());
});

self.addEventListener("push", (event) => {
	let payload = {
		tag: "drone-notification",
		title: "Drone",
		body: "Research update available",
		url: "/",
	};
	if (event.data) {
		try {
			const parsed = event.data.json();
			if (parsed && typeof parsed === "object") {
				const safeUrl = sanitizeNotificationUrl(parsed.url);
				const parsedSafe = new URL(safeUrl);
				payload = {
					tag: typeof parsed.tag === "string" && parsed.tag ? parsed.tag : payload.tag,
					title: typeof parsed.title === "string" && parsed.title ? parsed.title : payload.title,
					body: typeof parsed.body === "string" && parsed.body ? parsed.body : payload.body,
					url: `${parsedSafe.pathname}${parsedSafe.search}${parsedSafe.hash}`,
				};
			}
		} catch {
			const text = event.data.text();
			if (text) payload.body = text.slice(0, 160);
		}
	}
	event.waitUntil(
		self.registration.showNotification(payload.title, {
			body: payload.body,
			tag: payload.tag,
			icon: "/icons/icon-192.png",
			badge: "/icons/icon-192.png",
			data: { url: payload.url },
		}),
	);
});

self.addEventListener("notificationclick", (event) => {
	event.notification.close();
	const rawUrl =
		event.notification.data && typeof event.notification.data.url === "string"
			? event.notification.data.url
			: "/";
	const targetUrl = sanitizeNotificationUrl(rawUrl);
	event.waitUntil(
		self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((windowClients) => {
			for (const client of windowClients) {
				try {
					if (new URL(client.url).origin === self.location.origin && "focus" in client) {
						return client.focus();
					}
				} catch {
					// Ignore malformed client URLs
				}
			}
			return self.clients.openWindow(targetUrl);
		}),
	);
});
