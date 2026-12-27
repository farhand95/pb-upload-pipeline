import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { compressPdfPipeline } from '../dist/index.js';

const originalSetTimeout = globalThis.setTimeout;
const originalClearTimeout = globalThis.clearTimeout;

afterEach(() => {
	globalThis.setTimeout = originalSetTimeout;
	globalThis.clearTimeout = originalClearTimeout;
});

function makeValidPdfFile(name = 'sample.pdf') {
	return new File(
		['%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n'],
		name,
		{ type: 'application/pdf' }
	);
}

describe('pdfCompressor abort signal and timeout cleanup', () => {
	it('rejects immediately when AbortSignal is already aborted before validation', async () => {
		const controller = new AbortController();
		controller.abort();
		const statuses = [];

		await assert.rejects(
			() =>
				compressPdfPipeline(makeValidPdfFile(), {
					signal: controller.signal,
					onStatus: (stage) => statuses.push(stage)
				}),
			(err) => err instanceof Error && err.name === 'AbortError'
		);

		assert.deepEqual(statuses, []);
	});

	it('preserves custom Error reason when AbortSignal is aborted with a reason', async () => {
		const controller = new AbortController();
		const reason = new Error('User cancelled PDF upload');
		controller.abort(reason);

		await assert.rejects(
			() => compressPdfPipeline(makeValidPdfFile(), { signal: controller.signal }),
			(err) => err === reason
		);
	});

	it('rejects on abort even in non-strict mode and cleans up timeout handle', async () => {
		const clearedHandles = [];
		const createdHandles = [];

		globalThis.setTimeout = (fn, ms, ...args) => {
			const handle = originalSetTimeout(fn, ms, ...args);
			createdHandles.push(handle);
			return handle;
		};
		globalThis.clearTimeout = (handle) => {
			clearedHandles.push(handle);
			return originalClearTimeout(handle);
		};

		const controller = new AbortController();
		const promise = compressPdfPipeline(makeValidPdfFile(), {
			signal: controller.signal,
			strict: false,
			timeoutMs: 10_000,
			onStatus: (stage) => {
				if (stage === 'compressing') {
					controller.abort();
				}
			}
		});

		await assert.rejects(
			() => promise,
			(err) => err instanceof Error && err.name === 'AbortError'
		);

		for (const handle of createdHandles) {
			assert.ok(
				clearedHandles.includes(handle),
				'Expected timeout handle created during PDF compression to be cleared'
			);
		}
	});

	it('clears timeout handle in finally when compression falls back and reports onStatus progression', async () => {
		const clearedHandles = [];
		const createdHandles = [];

		globalThis.setTimeout = (fn, ms, ...args) => {
			const handle = originalSetTimeout(fn, ms, ...args);
			createdHandles.push(handle);
			return handle;
		};
		globalThis.clearTimeout = (handle) => {
			clearedHandles.push(handle);
			return originalClearTimeout(handle);
		};

		const statuses = [];
		const pdf = makeValidPdfFile('progress.pdf');
		const result = await compressPdfPipeline(pdf, {
			timeoutMs: 25,
			onStatus: (stage, progress) => statuses.push({ stage, progress })
		});

		assert.equal(result.primary.file, pdf);
		assert.equal(statuses[0].stage, 'validating');
		assert.equal(statuses[0].progress, 0);
		assert.ok(statuses.some((s) => s.stage === 'loading-engine'));
		assert.ok(statuses.some((s) => s.stage === 'compressing'));
		assert.equal(statuses[statuses.length - 1].stage, 'done');
		assert.equal(statuses[statuses.length - 1].progress, 100);

		for (const handle of createdHandles) {
			assert.ok(
				clearedHandles.includes(handle),
				'Expected timeout handle to be cleared in finally'
			);
		}
	});
});
