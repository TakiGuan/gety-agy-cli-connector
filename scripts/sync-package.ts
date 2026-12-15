/**
 * Keeps package.json in sync with manifest.json, the single source of the
 * connector's metadata. Gety reads the manifest of an npm package from the
 * `gety` object of its package.json, so this script copies the whole manifest
 * there and derives `version`, `description`, and `files` from it.
 */

interface Manifest {
	version: string;
	description?: string;
	entry: string;
	icon?: string;
}

const root = new URL('../', import.meta.url);
const packageUrl = new URL('package.json', root);

if (import.meta.main) {
	const check = Deno.args.includes('--check');
	const manifest: Manifest = JSON.parse(
		await Deno.readTextFile(new URL('manifest.json', root)),
	);
	const text = await Deno.readTextFile(packageUrl);
	const pkg: Record<string, unknown> = JSON.parse(text);

	pkg.version = manifest.version;
	pkg.description = (manifest.description ?? '').split(/\r?\n/)[0].trim();
	const files = [
		manifest.entry,
		`${manifest.entry}.map`,
		...(manifest.icon ? [manifest.icon] : []),
		'CHANGELOG.md',
	].map((path) => path.replace(/^\.\//, ''));
	pkg.files = files;
	pkg.gety = manifest;
	const synced = `${JSON.stringify(pkg, null, '\t')}\n`;

	if (check) {
		const errors: string[] = [];
		if (synced !== text) {
			errors.push(
				'package.json is out of date with manifest.json; run `deno task sync`',
			);
		}
		for (const file of files) {
			try {
				await Deno.stat(new URL(file, root));
			} catch (error) {
				if (!(error instanceof Deno.errors.NotFound)) {
					throw error;
				}
				errors.push(`${file} is missing; run \`deno task build\``);
			}
		}
		for (const error of errors) {
			console.error(`error: ${error}`);
		}
		Deno.exit(errors.length > 0 ? 1 : 0);
	}

	if (synced !== text) {
		await Deno.writeTextFile(packageUrl, synced);
		console.log('synced package.json');
	}
}
