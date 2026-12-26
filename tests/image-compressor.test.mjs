import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import {
	compressImagePipeline,
	compressImage,
	formatFileSize,
	PURPOSE_PROFILES,
	SECURITY_INVARIANTS
} from '../dist/index.js';

const origImage = globalThis.Image;
const origDocument = globalThis.document;
const origCreateObjectURL = URL.createObjectURL;
const origRevokeObjectURL = URL.revokeObjectURL;

// Minimal valid magic-byte headers
const JPEG_HEADER = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0, 0, 0, 0]);
const WEBP_HEADER = new Uint8Array([
	0x52, 0x49, 0x46, 0x46, // RIFF
	0x24, 0x00, 0x00, 0x00,
	0x57, 0x45, 0x42, 0x50, // WEBP
	0x56, 0x50, 0x38, 0x20
]);

function makeFile(header, size = 1024, name = 'photo.jpg', type = 'image/jpeg') {
	const buf = new Uint8Array(Math.max(size, header.length));
	buf.set(header, 0);
	return new File([buf], name, { type });
}

function installBrowserMocks({
	naturalWidth = 1600,
	naturalHeight = 800,
	imageError = false,
	nullContext = false,
	onToBlob
} = {}) {
	const canvases = [];
	const revokedUrls = [];
	let urlSeq = 0;

	URL.createObjectURL = () => `blob:mock-${++urlSeq}`;
	URL.revokeObjectURL = (u) => {
		revokedUrls.push(u);
	};

	globalThis.Image = class MockImage {
		constructor() {
			this.naturalWidth = naturalWidth;
			this.naturalHeight = naturalHeight;
			this.width = naturalWidth;
			this.height = naturalHeight;
			this.onload = null;
			this.onerror = null;
		}
		set src(_val) {
			queueMicrotask(() => {
				if (imageError) this.onerror?.(new Error('decode error'));
				else this.onload?.();
			});
		}
	};

	globalThis.document = {
		createElement(tag) {
			assert.equal(tag, 'canvas');
			const canvas = {
				width: 0,
				height: 0,
				getContext(kind) {
					if (nullContext || kind !== '2d') return null;
					return {
						imageSmoothingEnabled: false,
						imageSmoothingQuality: 'low',
						drawImage() {}
					};
				},
				toBlob(cb, mimeType, quality) {
					if (onToBlob) {
						const blob = onToBlob(mimeType, quality, canvas);
						cb(blob);
						return;
					}
					cb(new Blob([new Uint8Array(100)], { type: mimeType }));
				}
			};
			canvases.push(canvas);
			return canvas;
		}
	};

	return { canvases, revokedUrls };
}

beforeEach(() => {
	installBrowserMocks();
});

afterEach(() => {
	globalThis.Image = origImage;
	globalThis.document = origDocument;
	URL.createObjectURL = origCreateObjectURL;
	URL.revokeObjectURL = origRevokeObjectURL;
});

describe('imageCompressor input & security guards', () => {
	it('rejects empty 0-byte files', async () => {
		const empty = new File([], 'empty.jpg', { type: 'image/jpeg' });
		await assert.rejects(() => compressImagePipeline(empty), /kosong/i);
	});

	it('rejects files exceeding purpose rawInputLimitBytes', async () => {
		const limit = PURPOSE_PROFILES.general.rawInputLimitBytes;
		const oversized = makeFile(JPEG_HEADER, limit + 1, 'huge.jpg');
		await assert.rejects(() => compressImagePipeline(oversized, { purpose: 'general' }), /melebihi batas maksimal/i);
	});

	it('rejects invalid magic bytes', async () => {
		const fake = new File([new Uint8Array(64)], 'fake.jpg', { type: 'image/jpeg' });
		await assert.rejects(() => compressImagePipeline(fake), /Validasi keamanan gambar gagal/i);
	});

	it('throws AbortError when signal is already aborted', async () => {
		const controller = new AbortController();
		controller.abort();
		await assert.rejects(
			() => compressImagePipeline(makeFile(JPEG_HEADER), { signal: controller.signal }),
			(err) => err?.name === 'AbortError'
		);
	});

	it('rejects images exceeding MAX_DIMENSION or MAX_TOTAL_PIXELS', async () => {
		installBrowserMocks({
			naturalWidth: SECURITY_INVARIANTS.MAX_DIMENSION + 1,
			naturalHeight: 100
		});
		await assert.rejects(
			() => compressImagePipeline(makeFile(JPEG_HEADER)),
			/Dimensi gambar terlalu besar/i
		);
	});
});

describe('imageCompressor dimension clamping', () => {
	it('clamps landscape image longest edge to tier maxDimension', async () => {
		const { canvases } = installBrowserMocks({ naturalWidth: 2000, naturalHeight: 1000 });
		const res = await compressImagePipeline(makeFile(JPEG_HEADER), { tier: 'medium', generateThumbnail: false });
		assert.equal(canvases.length, 1);
		assert.equal(res.primary.width, 720);
		assert.equal(res.primary.height, 360);
	});

	it('clamps portrait image using customMaxDimension without distorting ratio', async () => {
		installBrowserMocks({ naturalWidth: 1000, naturalHeight: 2000 });
		const res = await compressImagePipeline(makeFile(JPEG_HEADER), {
			customMaxDimension: 500,
			generateThumbnail: false
		});
		assert.equal(res.primary.width, 250);
		assert.equal(res.primary.height, 500);
	});

	it('does not upscale images smaller than maxDimension', async () => {
		installBrowserMocks({ naturalWidth: 400, naturalHeight: 300 });
		const res = await compressImagePipeline(makeFile(JPEG_HEADER), { tier: 'medium', generateThumbnail: false });
		assert.equal(res.primary.width, 400);
		assert.equal(res.primary.height, 300);
	});

	it('skips canvas recompression for already-optimized WebP within ceiling', async () => {
		const { canvases } = installBrowserMocks({ naturalWidth: 640, naturalHeight: 480 });
		const webp = makeFile(WEBP_HEADER, 2048, 'opt.webp', 'image/webp');
		const res = await compressImagePipeline(webp, { tier: 'medium', generateThumbnail: false });
		assert.equal(canvases.length, 0);
		assert.equal(res.primary.mimeType, 'image/webp');
		assert.equal(res.ceilingMet, true);
	});
});

describe('imageCompressor quality stepping & size-cap guards', () => {
	it('steps quality down by 0.06 until output meets customCeilingBytes', async () => {
		const seenQualities = [];
		installBrowserMocks({
			naturalWidth: 1000,
			naturalHeight: 800,
			onToBlob(mimeType, quality) {
				seenQualities.push(quality);
				const size = quality <= 0.66 ? 120 : 500;
				return new Blob([new Uint8Array(size)], { type: mimeType });
			}
		});

		const res = await compressImagePipeline(makeFile(JPEG_HEADER), {
			tier: 'medium', // initial 0.78, floor 0.65
			customCeilingBytes: 200,
			generateThumbnail: false
		});

		assert.deepEqual(seenQualities, [0.78, 0.72, 0.66]);
		assert.equal(res.ceilingMet, true);
		assert.equal(res.qualityReached, 0.66);
		assert.equal(res.warning, undefined);
	});

	it('stops at qualityFloor and emits warning when ceiling cannot be met', async () => {
		const seenQualities = [];
		installBrowserMocks({
			naturalWidth: 1000,
			naturalHeight: 800,
			onToBlob(mimeType, quality) {
				seenQualities.push(quality);
				return new Blob([new Uint8Array(5000)], { type: mimeType });
			}
		});

		const res = await compressImagePipeline(makeFile(JPEG_HEADER), {
			tier: 'medium', // initial 0.78, floor 0.65
			customCeilingBytes: 100,
			generateThumbnail: false
		});

		assert.equal(res.ceilingMet, false);
		assert.equal(res.qualityReached, 0.66);
		assert.ok(res.warning && res.warning.includes(formatFileSize(5000)));
		assert.ok(seenQualities.every((q) => q >= 0.65));
	});

	it('generates thumbnail when requested', async () => {
		const { canvases } = installBrowserMocks({ naturalWidth: 1200, naturalHeight: 900 });
		const res = await compressImagePipeline(makeFile(JPEG_HEADER), {
			tier: 'medium',
			generateThumbnail: true
		});
		assert.equal(canvases.length, 2);
		assert.ok(res.thumbnail);
		assert.ok(res.thumbnail.width <= PURPOSE_PROFILES.general.thumbnailWidth);
	});
});

describe('imageCompressor fallback behavior', () => {
	it('throws when canvas 2d context is unavailable', async () => {
		installBrowserMocks({ nullContext: true });
		await assert.rejects(
			() => compressImagePipeline(makeFile(JPEG_HEADER), { generateThumbnail: false }),
			/Gagal menginisialisasi canvas context/i
		);
	});

	it('falls back to image/jpeg when WebP toBlob returns null', async () => {
		const requestedMimeTypes = [];
		installBrowserMocks({
			onToBlob(mimeType) {
				requestedMimeTypes.push(mimeType);
				if (mimeType === 'image/webp') return null;
				return new Blob([new Uint8Array(80)], { type: mimeType });
			}
		});

		const res = await compressImagePipeline(makeFile(JPEG_HEADER, 1024, 'fallback.png', 'image/png'), {
			generateThumbnail: false
		});

		assert.deepEqual(requestedMimeTypes, ['image/webp', 'image/jpeg']);
		assert.equal(res.primary.mimeType, 'image/jpeg');
		assert.ok(res.primary.file.name.endsWith('.jpg'));
	});

	it('throws when both WebP and JPEG toBlob return null', async () => {
		installBrowserMocks({ onToBlob: () => null });
		await assert.rejects(
			() => compressImagePipeline(makeFile(JPEG_HEADER), { generateThumbnail: false }),
			/Gagal mengekspor canvas gambar/i
		);
	});

	it('compressImage helper returns backward-compatible shape', async () => {
		const res = await compressImage(makeFile(JPEG_HEADER), { maxWidth: 640, quality: 0.7 });
		assert.ok(res.file instanceof File);
		assert.ok(res.blob instanceof Blob);
		assert.equal(typeof res.compressedSize, 'number');
		assert.equal(typeof res.originalSize, 'number');
		assert.equal(typeof res.savedPercentage, 'number');
	});
});
