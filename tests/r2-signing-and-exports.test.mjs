import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import * as publicApi from '../dist/index.js';
import {
	uploadToR2,
	PdfValidationError,
	UploadPipelineError
} from '../dist/index.js';

const originalFetch = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = originalFetch;
});

describe('r2Client SigV4 canonical URI, domain formatting, and network errors', () => {
	const baseConfig = {
		accountId: 'acc-test',
		accessKeyId: 'AKIAUNITTEST',
		secretAccessKey: 'SECRETUNITTEST',
		bucket: 'pb-media',
		publicDomain: 'https://media.pengrajinbogor.com'
	};

	it('constructs upload URL and SigV4 Authorization header for special-character keys', async () => {
		let capturedUrl = '';
		let capturedHeaders = null;

		globalThis.fetch = async (url, init) => {
			capturedUrl = String(url);
			capturedHeaders = init.headers;
			return new Response(null, { status: 200, headers: { etag: '"special-etag"' } });
		};

		const key = 'uploads/sofa & kursi/foto produk #1 (final).webp';
		const result = await uploadToR2(key, new Uint8Array([10, 20, 30]), 'image/webp', baseConfig);

		assert.equal(result.success, true);
		assert.equal(result.storagePath, key);
		assert.equal(result.etag, '"special-etag"');
		assert.equal(result.publicUrl, 'https://media.pengrajinbogor.com/uploads/sofa & kursi/foto produk #1 (final).webp');

		// Verify the fetch URL received the bucket + key and SigV4 signed headers are complete
		const expectedBase = 'https://acc-test.r2.cloudflarestorage.com/pb-media/uploads/';
		assert.ok(capturedUrl.startsWith(expectedBase), `Unexpected upload URL: ${capturedUrl}`);
		assert.ok(capturedUrl.includes('sofa'), 'Upload URL should contain key segment');
		assert.match(
			capturedHeaders.Authorization,
			/^AWS4-HMAC-SHA256 Credential=AKIAUNITTEST\/\d{8}\/auto\/s3\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/
		);
		assert.match(capturedHeaders['x-amz-content-sha256'], /^[0-9a-f]{64}$/);
		assert.match(capturedHeaders['x-amz-date'], /^\d{8}T\d{6}Z$/);
		assert.equal(capturedHeaders['Host'], 'acc-test.r2.cloudflarestorage.com');
		assert.equal(capturedHeaders['Content-Type'], 'image/webp');
	});

	it('produces deterministic identical payload hash for Blob and Uint8Array bodies', async () => {
		const hashes = [];
		globalThis.fetch = async (_url, init) => {
			hashes.push(init.headers['x-amz-content-sha256']);
			return new Response(null, { status: 200 });
		};

		const bytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
		const blob = new Blob([bytes], { type: 'application/octet-stream' });

		await uploadToR2('a/bytes.bin', bytes, 'application/octet-stream', baseConfig);
		await uploadToR2('a/blob.bin', blob, 'application/octet-stream', baseConfig);

		assert.equal(hashes.length, 2);
		assert.equal(hashes[0], hashes[1]);
	});

	it('formats custom publicDomain with or without trailing slash and nested path prefix', async () => {
		globalThis.fetch = async () => new Response(null, { status: 200 });

		const cases = [
			{
				domain: 'https://cdn.pengrajinbogor.com',
				key: 'products/chair.webp',
				expected: 'https://cdn.pengrajinbogor.com/products/chair.webp'
			},
			{
				domain: 'https://cdn.pengrajinbogor.com/',
				key: '/products/chair.webp',
				expected: 'https://cdn.pengrajinbogor.com/products/chair.webp'
			},
			{
				domain: 'https://cdn.pengrajinbogor.com/media/',
				key: 'uploads/sofa.webp',
				expected: 'https://cdn.pengrajinbogor.com/media/uploads/sofa.webp'
			},
			{
				domain: '',
				key: 'uploads/fallback.webp',
				expected: 'https://pengrajinbogor.pages.dev/media/uploads/fallback.webp'
			}
		];

		for (const c of cases) {
			const result = await uploadToR2(c.key, new Uint8Array([1]), 'image/webp', {
				...baseConfig,
				publicDomain: c.domain
			});
			assert.equal(result.publicUrl, c.expected);
		}
	});

	it('propagates AbortError and network TypeError rejections from fetch', async () => {
		globalThis.fetch = async () => {
			throw new DOMException('The operation was aborted.', 'AbortError');
		};
		await assert.rejects(
			() => uploadToR2('abort.webp', new Uint8Array([1]), 'image/webp', baseConfig),
			(err) => err && err.name === 'AbortError'
		);

		globalThis.fetch = async () => {
			throw new TypeError('Failed to fetch');
		};
		await assert.rejects(
			() => uploadToR2('net.webp', new Uint8Array([1]), 'image/webp', baseConfig),
			(err) => err instanceof TypeError && err.message.includes('Failed to fetch')
		);
	});
});

describe('public API export contract (src/index.ts)', () => {
	it('exports all expected functions, constants, and error classes', () => {
		const expectedExports = [
			'COMPRESSION_TIERS',
			'PDF_DEFAULT_TIMEOUT_MS',
			'PDF_MAX_SIZE_BYTES',
			'PURPOSE_PROFILES',
			'PdfValidationError',
			'SECURITY_INVARIANTS',
			'UploadPipelineError',
			'compressCommunityImage',
			'compressImage',
			'compressImagePipeline',
			'compressPaymentProof',
			'compressPdfPipeline',
			'createUploadPipeline',
			'formatFileSize',
			'processAndUploadImage',
			'sanitizeErrorMessage',
			'uploadToR2',
			'validateImageMagicBytes'
		];

		for (const name of expectedExports) {
			assert.ok(name in publicApi, `Expected export "${name}" in src/index.ts`);
		}
	});

	it('maintains instanceof Error invariants for PdfValidationError and UploadPipelineError', () => {
		const pdfErr = new PdfValidationError('Invalid PDF header');
		assert.equal(pdfErr instanceof Error, true);
		assert.equal(pdfErr instanceof PdfValidationError, true);
		assert.equal(pdfErr.name, 'PdfValidationError');
		assert.equal(pdfErr.message, 'Invalid PDF header');

		const uploadErr = new UploadPipelineError('Upload timed out', 'NETWORK_ERROR', true);
		assert.equal(uploadErr instanceof Error, true);
		assert.equal(uploadErr instanceof UploadPipelineError, true);
		assert.equal(uploadErr.name, 'UploadPipelineError');
		assert.equal(uploadErr.message, 'Upload timed out');
		assert.equal(uploadErr.code, 'NETWORK_ERROR');
		assert.equal(uploadErr.retryable, true);
	});
});
