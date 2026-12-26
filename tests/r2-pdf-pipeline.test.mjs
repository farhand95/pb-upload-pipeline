import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import {
	uploadToR2,
	compressPdfPipeline,
	processAndUploadImage,
	UploadPipelineError,
	PURPOSE_PROFILES
} from '../dist/index.js';

const originalFetch = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = originalFetch;
});

function makePrecompressedResult(overrides = {}) {
	const blob = new Blob([new Uint8Array(64)], { type: 'image/webp' });
	const file = new File([blob], 'photo.webp', { type: 'image/webp' });
	return {
		primary: {
			file,
			blob,
			size: 64,
			width: 800,
			height: 600,
			previewUrl: '',
			mimeType: 'image/webp',
			ceilingMet: true,
			...overrides.primary
		},
		thumbnail: overrides.thumbnail,
		tierUsed: 'medium',
		purposeUsed: 'general',
		originalSize: 256,
		totalSavedBytes: 192,
		savedPercentage: 75,
		ceilingMet: true,
		durationMs: 10,
		...overrides.root
	};
}

describe('r2Client uploadToR2', () => {
	const baseConfig = {
		accountId: 'acc123',
		accessKeyId: 'AKIAEXAMPLE',
		secretAccessKey: 'SECRETEXAMPLE',
		bucket: 'test-bucket',
		publicDomain: 'https://cdn.example.com/'
	};

	it('throws when credentials are missing', async () => {
		await assert.rejects(
			() => uploadToR2('a/b.webp', new Uint8Array([1, 2, 3]), 'image/webp', { ...baseConfig, accessKeyId: '' }),
			/not configured/i
		);
		await assert.rejects(
			() => uploadToR2('a/b.webp', new Uint8Array([1, 2, 3]), 'image/webp', { ...baseConfig, secretAccessKey: '' }),
			/not configured/i
		);
	});

	it('signs request with AWS4-HMAC-SHA256 and normalizes paths on success', async () => {
		let capturedUrl = '';
		let capturedInit = null;
		globalThis.fetch = async (url, init) => {
			capturedUrl = String(url);
			capturedInit = init;
			return new Response(null, { status: 200, headers: { etag: '"etag-1"' } });
		};

		const result = await uploadToR2('/uploads/photo.webp', new Uint8Array([1, 2, 3, 4]), 'image/webp', baseConfig);

		assert.equal(capturedUrl, 'https://acc123.r2.cloudflarestorage.com/test-bucket/uploads/photo.webp');
		assert.equal(capturedInit.method, 'PUT');
		assert.match(capturedInit.headers.Authorization, /^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE\//);
		assert.ok(capturedInit.headers['x-amz-content-sha256']);
		assert.ok(capturedInit.headers['x-amz-date']);
		assert.deepEqual(result, {
			success: true,
			publicUrl: 'https://cdn.example.com/uploads/photo.webp',
			storagePath: 'uploads/photo.webp',
			etag: '"etag-1"'
		});
	});

	it('uses default publicDomain when config.publicDomain is empty', async () => {
		globalThis.fetch = async () => new Response(null, { status: 200 });
		const result = await uploadToR2('x.webp', new Uint8Array([9]), 'image/webp', { ...baseConfig, publicDomain: '' });
		assert.equal(result.publicUrl, 'https://pengrajinbogor.pages.dev/media/x.webp');
	});

	it('throws with HTTP status and truncated body on non-OK response', async () => {
		const longError = 'E'.repeat(200);
		globalThis.fetch = async () => new Response(longError, { status: 403 });
		await assert.rejects(
			() => uploadToR2('x.webp', new Uint8Array([1]), 'image/webp', baseConfig),
			(err) => err instanceof Error && err.message.includes('[403]') && err.message.length < 220
		);
	});
});

describe('pdfCompressor fallback behavior', () => {
	const minimalValidPdf = new File(
		['%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n'],
		'sample.pdf',
		{ type: 'application/pdf' }
	);

	it('falls back to original PDF and emits warning when compression fails in non-strict mode', async () => {
		const statuses = [];
		const result = await compressPdfPipeline(minimalValidPdf, {
			timeoutMs: 25,
			onStatus: (stage) => statuses.push(stage)
		});

		assert.equal(result.primary.file, minimalValidPdf);
		assert.equal(result.primary.mimeType, 'application/pdf');
		assert.equal(result.originalSize, minimalValidPdf.size);
		assert.equal(result.savedPercentage, 0);
		assert.ok(result.warning, 'Expected a fallback warning');
		assert.equal(statuses[0], 'validating');
		assert.equal(statuses[statuses.length - 1], 'done');
	});

	it('rethrows compression failure when strict mode is enabled', async () => {
		await assert.rejects(
			() => compressPdfPipeline(minimalValidPdf, { strict: true, timeoutMs: 25 }),
			(err) => err instanceof Error
		);
	});
});

describe('uploadPipeline size-cap, abort, and storage error paths', () => {
	it('throws CEILING_EXCEEDED when compressed artifact exceeds hard ceiling limit', async () => {
		const file = new File([new Uint8Array(16)], 'big.webp', { type: 'image/webp' });
		const profile = PURPOSE_PROFILES.avatar;
		const overLimit = Math.min(profile.rawInputLimitBytes, Math.max(profile.outputCeilingBytes * 2.5, 4 * 1024 * 1024)) + 1;

		await assert.rejects(
			() =>
				processAndUploadImage(
					{
						file,
						purpose: 'avatar',
						precompressedResult: makePrecompressedResult({ primary: { size: overLimit } })
					},
					{}
				),
			(err) => err instanceof UploadPipelineError && err.code === 'CEILING_EXCEEDED' && err.retryable === true
		);
	});

	it('throws ABORTED when AbortSignal is already aborted', async () => {
		const file = new File([new Uint8Array(16)], 'cancel.webp', { type: 'image/webp' });
		const controller = new AbortController();
		controller.abort();

		await assert.rejects(
			() =>
				processAndUploadImage(
					{
						file,
						purpose: 'general',
						signal: controller.signal,
						precompressedResult: makePrecompressedResult()
					},
					{}
				),
			(err) => err instanceof UploadPipelineError && err.code === 'ABORTED' && err.retryable === false
		);
	});

	it('throws STORAGE_ERROR when payment_proof upload lacks supabase client', async () => {
		const file = new File([new Uint8Array(16)], 'proof.jpg', { type: 'image/jpeg' });
		await assert.rejects(
			() =>
				processAndUploadImage(
					{
						file,
						purpose: 'payment_proof',
						precompressedResult: makePrecompressedResult()
					},
					{}
				),
			(err) => err instanceof UploadPipelineError && err.code === 'STORAGE_ERROR' && err.retryable === false
		);
	});

	it('throws sanitized STORAGE_ERROR when supabase upload fails for payment_proof', async () => {
		const file = new File([new Uint8Array(16)], 'proof.jpg', { type: 'image/jpeg' });
		const supabase = {
			storage: {
				from: () => ({
					upload: async () => ({ data: null, error: { message: 'denied at /internal/secret/bucket' } }),
					createSignedUrl: async () => ({ data: null, error: null }),
					getPublicUrl: (p) => ({ data: { publicUrl: p } })
				})
			}
		};

		await assert.rejects(
			() =>
				processAndUploadImage(
					{
						file,
						purpose: 'payment_proof',
						precompressedResult: makePrecompressedResult()
					},
					{ supabase }
				),
			(err) =>
				err instanceof UploadPipelineError &&
				err.code === 'STORAGE_ERROR' &&
				err.retryable === true &&
				err.message.includes('[protected-path]')
		);
	});

	it('throws NETWORK_ERROR when public gateway fails and no R2 credentials are configured', async () => {
		globalThis.fetch = async () => new Response('down', { status: 502 });
		const file = new File([new Uint8Array(16)], 'pub.webp', { type: 'image/webp' });

		await assert.rejects(
			() =>
				processAndUploadImage(
					{
						file,
						purpose: 'product_photo',
						precompressedResult: makePrecompressedResult()
					},
					{ uploadEndpoint: 'https://test.local/api/upload' }
				),
			(err) => err instanceof UploadPipelineError && err.code === 'NETWORK_ERROR' && err.retryable === true
		);
	});

	it('falls back to direct R2 upload when gateway fails and R2 credentials are provided', async () => {
		const calls = [];
		globalThis.fetch = async (url) => {
			calls.push(String(url));
			if (String(url).includes('/api/upload')) {
				return new Response('unavailable', { status: 503 });
			}
			return new Response(null, { status: 200 });
		};

		const file = new File([new Uint8Array(16)], 'fallback.webp', { type: 'image/webp' });
		const result = await processAndUploadImage(
			{
				file,
				purpose: 'community_post',
				precompressedResult: makePrecompressedResult()
			},
			{
				uploadEndpoint: 'https://test.local/api/upload',
				r2: {
					accountId: 'acc123',
					accessKeyId: 'AKIA',
					secretAccessKey: 'SECRET',
					bucket: 'media',
					publicDomain: 'https://cdn.example.com'
				}
			}
		);

		assert.equal(result.success, true);
		assert.ok(result.url.startsWith('https://cdn.example.com/uploads/community_post/'));
		assert.equal(result.thumbnailUrl, result.url);
		assert.equal(calls.length, 2);
		assert.ok(calls[1].includes('r2.cloudflarestorage.com'));
	});
});
