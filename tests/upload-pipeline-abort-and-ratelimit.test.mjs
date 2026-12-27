import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
	processAndUploadImage,
	UploadPipelineError,
	PURPOSE_PROFILES
} from '../dist/index.js';

function makeFile(name = 'photo.jpg', sizeBytes = 1024, type = 'image/jpeg') {
	const data = new Uint8Array(sizeBytes);
	return new File([data], name, { type });
}

function makePrecompressed(mimeType = 'image/webp', size = 512) {
	const blob = new Blob([new Uint8Array(size)], { type: mimeType });
	return {
		primary: {
			blob,
			width: 800,
			height: 600,
			size,
			mimeType
		},
		thumbnail: undefined,
		originalSize: 1024,
		savedPercentage: 50,
		tierUsed: 'standard'
	};
}

const originalFetch = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = originalFetch;
});

describe('uploadPipeline preflight before rate limit', () => {
	it('does not burn rate-limit quota on pre-aborted, oversized, or bad-extension calls', async () => {
		const purpose = 'avatar';
		const maxPerMinute = PURPOSE_PROFILES[purpose].rateLimit.maxPerMinute;
		const oversizedBytes = PURPOSE_PROFILES[purpose].rawInputLimitBytes + 1;

		// Spam pre-aborted calls well beyond maxPerMinute
		const controller = new AbortController();
		controller.abort();
		for (let i = 0; i < maxPerMinute + 3; i++) {
			await assert.rejects(
				() =>
					processAndUploadImage(
						{
							file: makeFile('avatar.jpg', 100),
							purpose,
							signal: controller.signal,
							precompressedResult: makePrecompressed()
						},
						{}
					),
				(err) => {
					assert.ok(err instanceof UploadPipelineError);
					assert.equal(err.code, 'ABORTED');
					assert.equal(err.retryable, false);
					return true;
				}
			);
		}

		// Spam oversized calls beyond maxPerMinute
		for (let i = 0; i < maxPerMinute + 3; i++) {
			await assert.rejects(
				() =>
					processAndUploadImage(
						{
							file: makeFile('huge.jpg', oversizedBytes),
							purpose,
							precompressedResult: makePrecompressed()
						},
						{}
					),
				(err) => {
					assert.ok(err instanceof UploadPipelineError);
					assert.equal(err.code, 'PREFLIGHT_ERROR');
					assert.equal(err.retryable, false);
					return true;
				}
			);
		}

		// Spam invalid-extension calls beyond maxPerMinute
		for (let i = 0; i < maxPerMinute + 3; i++) {
			await assert.rejects(
				() =>
					processAndUploadImage(
						{
							file: makeFile('script.exe', 100, 'application/octet-stream'),
							purpose,
							precompressedResult: makePrecompressed()
						},
						{}
					),
				(err) => {
					assert.ok(err instanceof UploadPipelineError);
					assert.equal(err.code, 'PREFLIGHT_ERROR');
					assert.equal(err.retryable, false);
					return true;
				}
			);
		}

		// A valid upload should still succeed because none of the invalid calls burned quota
		globalThis.fetch = async () =>
			new Response(JSON.stringify({ publicUrl: 'https://cdn.example.com/avatar.webp' }), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			});

		const result = await processAndUploadImage(
			{
				file: makeFile('ok.jpg', 100),
				purpose,
				precompressedResult: makePrecompressed()
			},
			{ uploadEndpoint: 'https://upload.example.com/api/upload' }
		);
		assert.equal(result.success, true);
		assert.equal(result.url, 'https://cdn.example.com/avatar.webp');
	});
});

describe('uploadPipeline AbortError preservation', () => {
	it('preserves AbortError from /api/upload as non-retryable ABORTED error', async () => {
		globalThis.fetch = async () => {
			const err = new Error('The operation was aborted.');
			err.name = 'AbortError';
			throw err;
		};

		await assert.rejects(
			() =>
				processAndUploadImage(
					{
						file: makeFile('item.jpg', 100),
						purpose: 'general',
						precompressedResult: makePrecompressed()
					},
					{
						uploadEndpoint: 'https://upload.example.com/api/upload',
						r2: {
							accountId: 'acc',
							bucket: 'bucket',
							accessKeyId: 'key',
							secretAccessKey: 'secret'
						}
					}
				),
			(err) => {
				assert.ok(err instanceof UploadPipelineError);
				assert.equal(err.code, 'ABORTED');
				assert.equal(err.retryable, false);
				return true;
			}
		);
	});

	it('preserves AbortError from direct R2 fallback as non-retryable ABORTED error', async () => {
		let callCount = 0;
		globalThis.fetch = async () => {
			callCount++;
			if (callCount === 1) {
				// First call (/api/upload) fails with non-OK so pipeline falls back to direct R2
				return new Response('Service Unavailable', { status: 503 });
			}
			// Second call (direct R2 PUT) aborts
			const err = new Error('Aborted during R2 upload');
			err.name = 'AbortError';
			throw err;
		};

		await assert.rejects(
			() =>
				processAndUploadImage(
					{
						file: makeFile('fallback.jpg', 100),
						purpose: 'general',
						precompressedResult: makePrecompressed()
					},
					{
						uploadEndpoint: 'https://upload.example.com/api/upload',
						r2: {
							accountId: 'acc',
							bucket: 'bucket',
							accessKeyId: 'key',
							secretAccessKey: 'secret'
						}
					}
				),
			(err) => {
				assert.ok(err instanceof UploadPipelineError);
				assert.equal(err.code, 'ABORTED');
				assert.equal(err.retryable, false);
				return true;
			}
		);
		assert.equal(callCount, 2);
	});
});
