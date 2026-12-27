import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { compressImagePipeline } from '../dist/index.js';

const origImage = globalThis.Image;
const origDocument = globalThis.document;
const origCreateObjectURL = URL.createObjectURL;
const origRevokeObjectURL = URL.revokeObjectURL;

const JPEG_HEADER = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0, 0, 0, 0]);

function makeFile(size = 1024, name = 'photo.jpg') {
	const buf = new Uint8Array(Math.max(size, JPEG_HEADER.length));
	buf.set(JPEG_HEADER, 0);
	return new File([buf], name, { type: 'image/jpeg' });
}

function installBrowserMocks({
	naturalWidth = 1200,
	naturalHeight = 900,
	onSetSrc,
	onToBlob
} = {}) {
	const createdUrls = [];
	const revokedUrls = [];
	const canvases = [];
	let urlSeq = 0;

	URL.createObjectURL = () => {
		const url = `blob:abort-mock-${++urlSeq}`;
		createdUrls.push(url);
		return url;
	};
	URL.revokeObjectURL = (url) => {
		revokedUrls.push(url);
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
			if (onSetSrc) {
				onSetSrc(this);
				return;
			}
			queueMicrotask(() => {
				this.onload?.();
			});
		}
	};

	globalThis.document = {
		createElement(tag) {
			assert.equal(tag, 'canvas');
			const canvasIndex = canvases.length;
			const canvas = {
				width: 0,
				height: 0,
				getContext(kind) {
					if (kind !== '2d') return null;
					return {
						imageSmoothingEnabled: false,
						imageSmoothingQuality: 'low',
						drawImage() {}
					};
				},
				toBlob(cb, mimeType, quality) {
					if (onToBlob) {
						const blob = onToBlob({ canvasIndex, mimeType, quality, canvas });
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

	return { createdUrls, revokedUrls, canvases };
}

afterEach(() => {
	globalThis.Image = origImage;
	globalThis.document = origDocument;
	URL.createObjectURL = origCreateObjectURL;
	URL.revokeObjectURL = origRevokeObjectURL;
});

describe('imageCompressor AbortSignal and previewUrl cleanup', () => {
	it('rejects with AbortError during image decode and revokes the decode object URL', async () => {
		const controller = new AbortController();
		const { createdUrls, revokedUrls, canvases } = installBrowserMocks({
			onSetSrc() {
				queueMicrotask(() => {
					controller.abort();
				});
			}
		});

		await assert.rejects(
			() => compressImagePipeline(makeFile(), { signal: controller.signal }),
			(err) => err?.name === 'AbortError'
		);

		assert.equal(createdUrls.length, 1);
		assert.deepEqual(revokedUrls, createdUrls);
		assert.equal(canvases.length, 0);
	});

	it('preserves custom Error abort reason', async () => {
		const controller = new AbortController();
		const reason = new Error('Cancelled by user');
		controller.abort(reason);
		installBrowserMocks();

		await assert.rejects(
			() => compressImagePipeline(makeFile(), { signal: controller.signal }),
			(err) => err === reason
		);
	});

	it('stops quality stepping immediately when aborted inside renderCanvasArtifact', async () => {
		const controller = new AbortController();
		const seenQualities = [];
		const { createdUrls, revokedUrls } = installBrowserMocks({
			onToBlob({ mimeType, quality }) {
				seenQualities.push(quality);
				if (seenQualities.length === 1) {
					controller.abort();
				}
				// Oversized blob so quality stepping would otherwise continue
				return new Blob([new Uint8Array(5000)], { type: mimeType });
			}
		});

		await assert.rejects(
			() =>
				compressImagePipeline(makeFile(), {
					tier: 'medium',
					customCeilingBytes: 100,
					generateThumbnail: false,
					signal: controller.signal
				}),
			(err) => err?.name === 'AbortError'
		);

		assert.equal(seenQualities.length, 1);
		// Only decode objectUrl was created and revoked; primary previewUrl was never created
		assert.equal(createdUrls.length, 1);
		assert.deepEqual(revokedUrls, createdUrls);
	});

	it('revokes primaryArtifact.previewUrl when thumbnail generation aborts', async () => {
		const controller = new AbortController();
		const { createdUrls, revokedUrls } = installBrowserMocks({
			onToBlob({ canvasIndex, mimeType }) {
				if (canvasIndex === 1) {
					controller.abort();
				}
				return new Blob([new Uint8Array(100)], { type: mimeType });
			}
		});

		await assert.rejects(
			() =>
				compressImagePipeline(makeFile(), {
					tier: 'medium',
					generateThumbnail: true,
					signal: controller.signal
				}),
			(err) => err?.name === 'AbortError'
		);

		// createdUrls[0] = decode URL, createdUrls[1] = primaryArtifact.previewUrl
		assert.equal(createdUrls.length, 2);
		assert.ok(revokedUrls.includes(createdUrls[0]));
		assert.ok(revokedUrls.includes(createdUrls[1]));
	});

	it('revokes primaryArtifact.previewUrl when thumbnail generation throws', async () => {
		const { createdUrls, revokedUrls } = installBrowserMocks({
			onToBlob({ canvasIndex, mimeType }) {
				if (canvasIndex === 1) {
					// Return null for both WebP and JPEG fallback so thumbnail generation throws
					return null;
				}
				return new Blob([new Uint8Array(100)], { type: mimeType });
			}
		});

		await assert.rejects(
			() =>
				compressImagePipeline(makeFile(), {
					tier: 'medium',
					generateThumbnail: true
				}),
			/Gagal mengekspor canvas gambar/i
		);

		assert.equal(createdUrls.length, 2);
		assert.ok(revokedUrls.includes(createdUrls[0]));
		assert.ok(revokedUrls.includes(createdUrls[1]));
	});
});
