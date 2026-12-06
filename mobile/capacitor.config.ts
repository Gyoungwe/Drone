import type { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
	appId: "ai.drone.mobile",
	appName: "Drone",
	webDir: "../packages/desktop/out/renderer",
	ios: {
		contentInset: "automatic",
	},
	server: {
		androidScheme: "https",
	},
};

export default config;
