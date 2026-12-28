import { plugin as effectUi } from "effect/ui/html/HtmlServerVite";
import { existsSync } from "node:fs";
import { builtinModules } from "node:module";
import type { Plugin } from "vite";
import { defineConfig } from "vite-plus";

import pkg from "./package.json" with { type: "json" };

const nodeBuiltins = new Set([...builtinModules, ...builtinModules.map((name) => `node:${name}`)]);

const serverOnly: Plugin = {
	name: "gatewai:server-only",
	enforce: "pre",
	applyToEnvironment: (environment) => environment.name === "client",
	resolveId(id, importer, options) {
		if (!("scan" in options && options.scan === true) && nodeBuiltins.has(id))
			this.error(`${id} imported by ${importer} reached the client bundle`);
	},
};

if (!process.env.VITEST && existsSync(".env.local")) process.loadEnvFile(".env.local");

const ignorePatterns = ["dist/**", "public/**"];

export default defineConfig({
	resolve: { tsconfigPaths: true },
	define: { __APP_VERSION__: JSON.stringify(pkg.version) },
	plugins: process.env.VITEST
		? []
		: [serverOnly, effectUi({ entry: "/src/entry.server.ts", serverOutDir: "dist/server" })],
	build: { outDir: "dist/client" },
	ssr: { noExternal: true },
	test: { environment: "node" },
	fmt: {
		useTabs: true,
		singleQuote: false,
		semi: true,
		ignorePatterns,
	},
	lint: {
		ignorePatterns,
		jsPlugins: [
			{
				name: "uinaf",
				specifier: import.meta.resolve("@uinaf/oxlint-plugin-no-comments"),
			},
		],
		rules: {
			"uinaf/no-comments": "error",
		},
		options: {
			typeAware: true,
			typeCheck: true,
		},
	},
	staged: {
		"*.{js,ts,json,md,css,yml,yaml}": "vp check --fix",
	},
});
