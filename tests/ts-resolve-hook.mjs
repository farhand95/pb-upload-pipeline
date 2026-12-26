import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

/**
 * Node ESM resolver hook for dist/ files compiled with TypeScript moduleResolution: "bundler",
 * which emits extensionless relative imports (e.g. `export * from './uploadConfig'`).
 */
registerHooks({
	resolve(specifier, context, nextResolve) {
		if (
			context.parentURL &&
			context.parentURL.includes('/dist/') &&
			specifier.startsWith('.') &&
			!path.extname(specifier)
		) {
			const parentDir = path.dirname(fileURLToPath(context.parentURL));
			const candidate = path.resolve(parentDir, `${specifier}.js`);
			if (existsSync(candidate)) {
				return {
					url: pathToFileURL(candidate).href,
					shortCircuit: true
				};
			}
		}
		return nextResolve(specifier, context);
	}
});
