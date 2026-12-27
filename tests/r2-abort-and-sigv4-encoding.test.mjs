import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { encodeCanonicalUriPath, uploadToR2 } from '../dist/r2Client.js';
import { processAndUploadImage } from '../dist/uploadPipeline.js';

const MOCK_CONFIG = {
	accountId: 'test-account',
	accessKeyId: 'test-key-id',
	secretAccessKey: 'test-secret-key',
	bucket: 'test-bucket',
	publicDomain: 'https://cdn.example.com/media'
};

const originalFetch = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = originalFetch;
});

describe('r2Client RFC-3986 canonical URI encoding', () => {
	it('percent-encodes reserved RFC-3986 characters per segment while preserving slashes', () => {
		assert.equal(
			encodeCanonicalUriPath("uploads/chat/hello world! (v1)'s*.jpg"),
			'uploads/chat/hello%20world%21%20%28v1%29%27s%2A.jpg'
		);
		assert.equal(
			encodeCanonicalUriPath('uploads/folder/kafe bogor.webp'),
			'uploads/folder/kafe%20bogor.webp'
		);
		assert.equal(
			encodeCanonicalUriPath('uploads/safe-name_1.2~ok.png'),
			'uploads/safe-name_1.2~ok.png'
		);
	});

	it('uses RFC-3986 encoded canonicalUri in uploadToR2 PUT request URL', async () => {
		let capturedUrl = '';
		let capturedAuth = '';

		globalThis.fetch = async (url, init) => {
			capturedUrl = String(url);
			capturedAuth = String(init?.headers?.Authorization || '');
			return new Response('', { status: 200, headers: { etag: '"etag-1"' } });
		};

		const res = await uploadToR2(
			"/uploads/special folder/a!b'c(d)e*f.jpg",
			new Uint8Array([1, 2, 3]),
			'image/jpeg',
			MOCK_CONFIG
		);

		assert.equal(res.success, true);
		assert.equal(
			capturedUrl,
			'https://test-account.r2.cloudflarestorage.com/test-bucket/uploads/special%20folder/a%21b%27c%28d%29e%2Af.jpg'
		);
		assert.match(capturedAuth, /^AWS4-HMAC-SHA256 Credential=test-key-id\//);
	});
});

describe('r2Client AbortSignal support', () => {
	it('rejects before calling fetch when signal is already aborted', async () => {
		let fetchCalled = false;
		globalThis.fetch = async () => {
			fetchCalled = true;
			return new Response('', { status: 200 });
		};

		const controller = new AbortController();
		controller.abort();

		await assert.rejects(
			() => uploadToR2('uploads/a.jpg', new Uint8Array([1]), 'image/jpeg', MOCK_CONFIG, { signal: controller.signal }),
			(err) => err?.name === 'AbortError'
		);
		assert.equal(fetchCalled, false);
	});

	it('rethrows custom Error abort reason before calling fetch', async () => {
		const controller = new AbortController();
		const customErr = new Error('user cancelled upload');
		controller.abort(customErr);

		await assert.rejects(
			() => uploadToR2('uploads/a.jpg', new Uint8Array([1]), 'image/jpeg', MOCK_CONFIG, { signal: controller.signal }),
			(err) => err === customErr
		);
	});

	it('forwards signal to fetch and propagates abort rejection', async () => {
		let seenSignal = undefined;
		const controller = new AbortController();

		globalThis.fetch = async (_url, init) => {
			seenSignal = init?.signal;
			const err = new Error('The operation was aborted.');
			err.name = 'AbortError';
			throw err;
		};

		await assert.rejects(
			() => uploadToR2('uploads/b.jpg', new Uint8Array([1, 2]), 'image/jpeg', MOCK_CONFIG, { signal: controller.signal }),
			(err) => err?.name === 'AbortError'
		);
		assert.equal(seenSignal, controller.signal);
	});

	it('forwards signal from processAndUploadImage direct R2 fallback calls', async () => {
		const controller = new AbortController();
		const r2Signals = [];

		globalThis.fetch = async (url, init) => {
			if (String(url) === '/api/upload') {
				return new Response('gateway unavailable', { status: 503 });
			}
			r2Signals.push(init?.signal);
			return new Response('', { status: 200, headers: { etag: '"ok"' } });
		};

		const file = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0])], 'photo.jpg', { type: 'image/jpeg' });
		const precompressedResult = {
			primary: {
				blob: new Blob([new Uint8Array([1, 2, 3])], { type: 'image/webp' }),
				width: 100,
				height: 100,
				size: 3,
				mimeType: 'image/webp'
			},
			thumbnail: {
				blob: new Blob([new Uint8Array([4, 5])], { type: 'image/webp' }),
				width: 50,
				height: 50,
				size: 2,
				mimeType: 'image/webp'
			},
			originalSize: 4,
			savedPercentage: 25,
			tierUsed: 'standard'
		};

		const result = await processAndUploadImage(
			{
				file,
				purpose: 'product_photo',
				precompressedResult,
				signal: controller.signal
			},
			{ r2: MOCK_CONFIG }
		);

		assert.equal(result.success, true);
		assert.equal(r2Signals.length, 2);
		assert.equal(r2Signals[0], controller.signal);
		assert.equal(r2Signals[1], controller.signal);
	});
});
