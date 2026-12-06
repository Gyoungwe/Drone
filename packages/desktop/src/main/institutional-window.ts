import type {
	InstitutionalBrowserPort,
	InstitutionalFetchOptions,
	InstitutionalFetchResult,
} from "@drone/backend";
import { BrowserWindow, net, session, shell } from "electron";

interface ElectronFetchInit extends RequestInit {
	session?: Electron.Session;
	bypassCustomProtocolHandlers?: boolean;
}

function getOrCreateLoginWindow(
	state: { loginWindow: BrowserWindow | null },
	partition: string,
	onNavigate: (url: string) => Promise<void>,
): BrowserWindow {
	if (state.loginWindow && !state.loginWindow.isDestroyed()) {
		state.loginWindow.focus();
		return state.loginWindow;
	}
	const win = new BrowserWindow({
		width: 1220,
		height: 860,
		show: true,
		title: "机构访问登录 - Drone",
		webPreferences: {
			partition,
			nodeIntegration: false,
			contextIsolation: true,
			sandbox: true,
		},
		autoHideMenuBar: true,
	});
	state.loginWindow = win;
	win.on("closed", () => {
		state.loginWindow = null;
	});
	win.webContents.setWindowOpenHandler(({ url }) => {
		if (url.startsWith("http://") || url.startsWith("https://")) {
			return { action: "allow" };
		}
		void shell.openExternal(url);
		return { action: "deny" };
	});
	win.webContents.on("did-navigate", (_event, url) => {
		void onNavigate(url);
	});
	win.webContents.on("did-finish-load", () => {
		void onNavigate(win.webContents.getURL());
	});
	return win;
}

async function fetchWithPartition(
	partition: string,
	url: string,
	options: InstitutionalFetchOptions = {},
): Promise<InstitutionalFetchResult> {
	const sess = session.fromPartition(partition);
	const timeoutMs = options.timeoutMs ?? 30_000;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const init: ElectronFetchInit = {
			method: "GET",
			headers: options.headers,
			signal: controller.signal,
			session: sess,
			bypassCustomProtocolHandlers: false,
		};
		const response = await net.fetch(url, init);
		const headers: Record<string, string> = {};
		response.headers.forEach((value, key) => {
			headers[key.toLowerCase()] = value;
		});
		const arrayBuf = await response.arrayBuffer();
		return {
			status: response.status,
			headers,
			body: new Uint8Array(arrayBuf),
			finalUrl: response.url || url,
		};
	} finally {
		clearTimeout(timer);
	}
}

/** Electron host implementation of `InstitutionalBrowserPort` injected into `@drone/backend`. */
export function createElectronInstitutionalBrowserPort(): InstitutionalBrowserPort {
	const state: { loginWindow: BrowserWindow | null } = { loginWindow: null };

	return {
		async getCookiesCount(partition: string): Promise<number> {
			const sess = session.fromPartition(partition);
			const cookies = await sess.cookies.get({});
			return cookies.length;
		},

		async clearSession(partition: string): Promise<void> {
			const sess = session.fromPartition(partition);
			await sess.clearStorageData({
				storages: ["cookies", "localstorage", "cachestorage", "indexdb", "serviceworkers"],
			});
		},

		async openWindow(
			partition: string,
			url: string,
			onNavigate: (url: string) => Promise<void>,
		): Promise<void> {
			const win = getOrCreateLoginWindow(state, partition, onNavigate);
			await win.loadURL(url);
			if (!win.isDestroyed()) {
				win.show();
				win.focus();
			}
		},

		fetch: fetchWithPartition,
	};
}
