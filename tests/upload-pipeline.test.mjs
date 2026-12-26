import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
	validateImageMagicBytes,
	compressPdfPipeline,
	PdfValidationError,
	PDF_MAX_SIZE_BYTES,
	COMPRESSION_TIERS,
	PURPOSE_PROFILES,
	SECURITY_INVARIANTS,
	formatFileSize,
	sanitizeErrorMessage,
	UploadPipelineError,
	processAndUploadImage,
	createUploadPipeline
} from '../dist/index.js';

function bytes(...values) {
	return new Uint8Array(values);
}

function asciiBytes(text, minLength = 16) {
	const encoded = new TextEncoder().encode(text);
	const out = new Uint8Array(Math.max(encoded.length, minLength));
	out.set(encoded);
	return out;
}

describe('validateImageMagicBytes', () => {
	it('accepts valid JPEG, PNG, WebP, and AVIF headers', () => {
		const jpeg = bytes(0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01);
		assert.deepEqual(validateImageMagicBytes(jpeg), {
			valid: true,
			detectedFormat: 'image/jpeg',
			extension: 'jpg'
		});

		const png = bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d);
		assert.deepEqual(validateImageMagicBytes(png.buffer), {
			valid: true,
			detectedFormat: 'image/png',
			extension: 'png'
		});

		const webp = asciiBytes('RIFF\x00\x00\x00\x00WEBP');
		assert.deepEqual(validateImageMagicBytes(webp), {
			valid: true,
			detectedFormat: 'image/webp',
			extension: 'webp'
		});

		const avif = bytes(0x00, 0x00, 0x00, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66);
		assert.deepEqual(validateImageMagicBytes(avif), {
			valid: true,
			detectedFormat: 'image/avif',
			extension: 'avif'
		});

		const avis = bytes(0x00, 0x00, 0x00, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x73);
		assert.deepEqual(validateImageMagicBytes(avis), {
			valid: true,
			detectedFormat: 'image/avif',
			extension: 'avif'
		});
	});

	it('rejects truncated buffers with CORRUPTED_FILE', () => {
		const res = validateImageMagicBytes(bytes(0xff, 0xd8, 0xff));
		assert.equal(res.valid, false);
		assert.equal(res.errorCode, 'CORRUPTED_FILE');
	});

	it('rejects MZ (Windows) and ELF (Linux) executables', () => {
		const mz = asciiBytes('MZ\x90\x00\x03\x00\x00\x00\x04\x00\x00\x00');
		const mzRes = validateImageMagicBytes(mz);
		assert.equal(mzRes.valid, false);
		assert.equal(mzRes.errorCode, 'EXECUTABLE_OR_SCRIPT_DETECTED');

		const elf = bytes(0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00);
		const elfRes = validateImageMagicBytes(elf);
		assert.equal(elfRes.valid, false);
		assert.equal(elfRes.errorCode, 'EXECUTABLE_OR_SCRIPT_DETECTED');
	});

	it('rejects SVG, XML, HTML, script, and shebang payloads', () => {
		for (const payload of ['<svg xmlns="x">', '<?xml version="1.0"?>', '<html><body></body>', '<script>alert(1)</script>', '#!/bin/sh\necho hi']) {
			const res = validateImageMagicBytes(asciiBytes(payload));
			assert.equal(res.valid, false, `Expected ${payload} to be rejected`);
			assert.equal(res.errorCode, 'UNSUPPORTED_FORMAT');
		}
	});

	it('rejects unrecognized binary headers with INVALID_MAGIC_BYTES', () => {
		const res = validateImageMagicBytes(asciiBytes('NOT_AN_IMAGE_AT_ALL'));
		assert.equal(res.valid, false);
		assert.equal(res.errorCode, 'INVALID_MAGIC_BYTES');
	});
});

describe('compressPdfPipeline magic-byte and size guards', () => {
	it('rejects empty (0-byte) PDF files', async () => {
		const emptyPdf = new File([], 'empty.pdf', { type: 'application/pdf' });
		await assert.rejects(
			() => compressPdfPipeline(emptyPdf),
			(err) => err instanceof PdfValidationError && /kosong/i.test(err.message)
		);
	});

	it('rejects PDF files exceeding PDF_MAX_SIZE_BYTES', async () => {
		const fakeOversized = {
			name: 'huge.pdf',
			type: 'application/pdf',
			size: PDF_MAX_SIZE_BYTES + 1,
			slice: () => ({ arrayBuffer: async () => new ArrayBuffer(5) }),
			arrayBuffer: async () => new ArrayBuffer(5)
		};
		await assert.rejects(
			() => compressPdfPipeline(fakeOversized),
			(err) => err instanceof PdfValidationError && /melebihi batas/i.test(err.message)
		);
	});

	it('rejects files missing %PDF- magic bytes', async () => {
		const spoofed = new File(['<!DOCTYPE html>fake pdf'], 'fake.pdf', { type: 'application/pdf' });
		await assert.rejects(
			() => compressPdfPipeline(spoofed),
			(err) => err instanceof PdfValidationError && /%PDF-/.test(err.message)
		);
	});
});

describe('upload config & file-type guards', () => {
	it('allows only raster image MIME types and extensions', () => {
		assert.deepEqual([...SECURITY_INVARIANTS.ALLOWED_MIME_TYPES], [
			'image/jpeg',
			'image/png',
			'image/webp',
			'image/avif'
		]);
		assert.ok(!SECURITY_INVARIANTS.ALLOWED_EXTENSIONS.includes('.svg'));
		assert.ok(!SECURITY_INVARIANTS.ALLOWED_EXTENSIONS.includes('.html'));
		assert.ok(!SECURITY_INVARIANTS.ALLOWED_EXTENSIONS.includes('.exe'));
		assert.ok(SECURITY_INVARIANTS.MAX_TOTAL_PIXELS > 0);
		assert.ok(SECURITY_INVARIANTS.MAX_DIMENSION > 0);
	});

	it('maps every purpose profile to a valid compression tier with positive limits', () => {
		for (const [key, profile] of Object.entries(PURPOSE_PROFILES)) {
			assert.equal(profile.purpose, key);
			assert.ok(profile.defaultTier in COMPRESSION_TIERS, `Invalid tier for ${key}`);
			assert.ok(profile.rawInputLimitBytes > 0);
			assert.ok(profile.outputCeilingBytes > 0);
			assert.ok(profile.rateLimit.maxPerMinute > 0);
		}
	});
});

describe('upload helpers', () => {
	it('formats file sizes accurately', () => {
		assert.equal(formatFileSize(0), '0 B');
		assert.equal(formatFileSize(512), '512 B');
		assert.equal(formatFileSize(1024), '1 KB');
		assert.equal(formatFileSize(1536), '1.5 KB');
		assert.equal(formatFileSize(1024 * 1024), '1 MB');
	});

	it('sanitizes internal paths, relations, and keys from error messages', () => {
		assert.equal(sanitizeErrorMessage(''), 'Gagal memproses berkas gambar.');
		assert.equal(
			sanitizeErrorMessage('Failed reading /var/secret/file.ts on server'),
			'Failed reading [protected-path] on server'
		);
		assert.equal(
			sanitizeErrorMessage('relation "media_assets" violates key "pk_1"'),
			'data store violates identifier'
		);
	});

	it('constructs UploadPipelineError with code and retryable flag', () => {
		const err = new UploadPipelineError('Too big', 'PREFLIGHT_ERROR', false);
		assert.equal(err.name, 'UploadPipelineError');
		assert.equal(err.code, 'PREFLIGHT_ERROR');
		assert.equal(err.retryable, false);
		assert.equal(err.message, 'Too big');
	});

	it('rejects disallowed extensions in processAndUploadImage preflight', async () => {
		const svgFile = new File(['<svg></svg>'], 'vector.svg', { type: 'image/svg+xml' });
		await assert.rejects(
			() => processAndUploadImage({ file: svgFile, purpose: 'general' }, {}),
			(err) => err instanceof UploadPipelineError && err.code === 'PREFLIGHT_ERROR' && err.retryable === false
		);
	});

	it('rejects oversized files in processAndUploadImage preflight', async () => {
		const avatarLimit = PURPOSE_PROFILES.avatar.rawInputLimitBytes;
		const bigFile = new File([new Uint8Array(10)], 'avatar.png', { type: 'image/png' });
		Object.defineProperty(bigFile, 'size', { value: avatarLimit + 1024 });
		await assert.rejects(
			() => processAndUploadImage({ file: bigFile, purpose: 'avatar' }, {}),
			(err) => err instanceof UploadPipelineError && err.code === 'PREFLIGHT_ERROR' && /melebihi batas/i.test(err.message)
		);
	});

	it('handles getSignedAssetUrl passthrough, missing client, and signed URL lookup', async () => {
		const noClient = createUploadPipeline({});
		assert.equal(await noClient.getSignedAssetUrl('vault', ''), '');
		assert.equal(await noClient.getSignedAssetUrl('vault', 'https://cdn.example.com/a.webp'), 'https://cdn.example.com/a.webp');
		assert.equal(await noClient.getSignedAssetUrl('vault', 'http://cdn.example.com/a.webp'), 'http://cdn.example.com/a.webp');
		assert.equal(await noClient.getSignedAssetUrl('vault', 'data:image/png;base64,abc'), 'data:image/png;base64,abc');
		assert.equal(await noClient.getSignedAssetUrl('vault', 'uploads/a.webp'), '');

		const withClient = createUploadPipeline({
			supabase: {
				storage: {
					from: () => ({
						upload: async () => ({ data: {}, error: null }),
						createSignedUrl: async (path) => ({ data: { signedUrl: `https://signed.local/${path}` }, error: null }),
						getPublicUrl: (path) => ({ data: { publicUrl: `https://public.local/${path}` } })
					})
				}
			}
		});
		assert.equal(await withClient.getSignedAssetUrl('vault', 'uploads/a.webp'), 'https://signed.local/uploads/a.webp');
	});
});
