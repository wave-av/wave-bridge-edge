// wave-bridge-edge — Workers-pool test config (mirrors the estate convention; see
// wave-spoke-template/vitest.config.ts). Runs the SRT-route suite inside the real workerd runtime
// via @cloudflare/vitest-plugin, loading the deployed wrangler.toml so the test env matches
// production bindings/vars. The deployed wrangler.toml keeps the [[containers]] srt-bridge binding
// COMMENTED OUT (image unpushed + CF Containers off), so there is no SRT_BRIDGE binding in tests —
// which is exactly the real "not activated" state the suite asserts.
//
// The package registers the Workers pool as a Vite plugin via cloudflareTest(). It is the renamed
// successor of @cloudflare/vitest-pool-workers.

import { defineConfig } from "vitest/config";
import { cloudflareTest } from "@cloudflare/vitest-plugin";

export default defineConfig({
	plugins: [
		cloudflareTest({
			wrangler: { configPath: "./wrangler.toml" },
		}),
	],
	test: {
		include: ["test/**/*.spec.ts"],
	},
});
