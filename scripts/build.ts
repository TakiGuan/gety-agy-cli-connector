import * as esbuild from 'esbuild';
import { builtinModules } from 'node:module';
import { generateManifestConfig } from './generate-manifest-config.ts';

const watch = Deno.args.includes('--watch');

const nodeBuiltinModules = new Set(builtinModules);
const nodeBuiltinAliasPlugin: esbuild.Plugin = {
	name: 'node-builtin-alias',
	setup(build) {
		build.onResolve({ filter: /^node:/ }, (args) => ({
			path: args.path,
			external: true,
		}));
		build.onResolve({ filter: /^[^./][^:]*$/ }, (args) => {
			if (!nodeBuiltinModules.has(args.path)) {
				return undefined;
			}

			return {
				path: `node:${args.path}`,
				external: true,
			};
		});
	},
};

const manifestConfigPlugin: esbuild.Plugin = {
	name: 'manifest-config',
	setup(build) {
		build.onStart(async () => {
			await generateManifestConfig();
		});
	},
};

const options: esbuild.BuildOptions = {
	entryPoints: ['src/index.ts'],
	outfile: 'dist/main.js',
	bundle: true,
	format: 'esm',
	platform: 'neutral',
	target: 'es2022',
	treeShaking: true,
	sourcemap: true,
	sourcesContent: true,
	external: ['@gety-ai/connector-sdk'],
	plugins: [
		manifestConfigPlugin,
		nodeBuiltinAliasPlugin,
	],
	logLevel: 'info',
};

if (watch) {
	const context = await esbuild.context(options);
	await context.watch();
	void watchManifestConfig();
	console.log('Watching src/index.ts, manifest.json, and dependencies...');
} else {
	await esbuild.build(options);
	esbuild.stop();
}

async function watchManifestConfig(): Promise<void> {
	const watcher = Deno.watchFs('manifest.json');
	for await (const event of watcher) {
		if (event.kind === 'access') {
			continue;
		}
		await generateManifestConfig();
	}
}
