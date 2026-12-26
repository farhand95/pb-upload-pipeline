import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
	COMPRESSION_TIERS,
	PURPOSE_PROFILES,
	SECURITY_INVARIANTS,
	PDF_MAX_SIZE_BYTES,
	PDF_DEFAULT_TIMEOUT_MS,
	validateImageMagicBytes,
	processAndUploadImage,
	UploadPipelineError
} from '../dist/index.js';

function asciiBytes(text, minLength = 12) {
	const encoded = new TextEncoder().encode(text);
	const out = new Uint8Array(Math.max(encoded.length, minLength));
	out.set(encoded);
	return out;
}

describe('uploadConfig COMPRESSION_TIERS invariants', () => {
	const expectedTiers = ['minimal', 'light', 'medium', 'strong', 'maximum', 'original'];

	it('defines all expected compression tiers with valid bounds', () => {
		assert.deepEqual(Object.keys(COMPRESSION_TIERS).sort(), [...expectedTiers].sort());

		for (const key of expectedTiers) {
			const tier = COMPRESSION_TIERS[key];
			assert.ok(tier.maxDimension > 0, `${key}: maxDimension must be positive`);
			assert.equal(tier.maxWidth, tier.maxDimension, `${key}: maxWidth should match maxDimension`);
			assert.equal(tier.maxHeight, tier.maxDimension, `${key}: maxHeight should match maxDimension`);
			assert.ok(tier.qualityFloor > 0 && tier.qualityFloor <= 1, `${key}: qualityFloor out of (0,1]`);
			assert.ok(tier.initialQuality >= tier.qualityFloor && tier.initialQuality <= 1, `${key}: initialQuality must be >= qualityFloor and <= 1`);
			assert.ok(tier.outputCeilingBytes > 0, `${key}: outputCeilingBytes must be positive`);
			assert.ok(['image/webp', 'image/avif', 'image/jpeg'].includes(tier.preferredFormat), `${key}: invalid preferredFormat`);
			assert.ok(tier.description.length > 0, `${key}: description must be non-empty`);
		}
	});

	it('strictly decreases maxDimension and outputCeilingBytes from minimal (1) to maximum (5)', () => {
		const ordered = ['minimal', 'light', 'medium', 'strong', 'maximum'];
		for (let i = 0; i < ordered.length - 1; i++) {
			const current = COMPRESSION_TIERS[ordered[i]];
			const next = COMPRESSION_TIERS[ordered[i + 1]];
			assert.equal(current.tierLevel, i + 1);
			assert.ok(current.maxDimension > next.maxDimension, `${ordered[i]} maxDimension should exceed ${ordered[i + 1]}`);
			assert.ok(current.outputCeilingBytes > next.outputCeilingBytes, `${ordered[i]} outputCeilingBytes should exceed ${ordered[i + 1]}`);
			assert.ok(current.qualityFloor >= next.qualityFloor, `${ordered[i]} qualityFloor should be >= ${ordered[i + 1]}`);
		}
		assert.equal(COMPRESSION_TIERS.original.tierLevel, 0);
		assert.ok(COMPRESSION_TIERS.original.maxDimension > COMPRESSION_TIERS.minimal.maxDimension);
	});
});

describe('uploadConfig PURPOSE_PROFILES invariants', () => {
	const expectedPurposes = [
		'chat_image',
		'product_photo',
		'community_post',
		'payment_proof',
		'avatar',
		'product_review',
		'general'
	];

	it('covers every UploadPurpose with consistent size, thumbnail, and rate-limit bounds', () => {
		assert.deepEqual(Object.keys(PURPOSE_PROFILES).sort(), [...expectedPurposes].sort());

		for (const purpose of expectedPurposes) {
			const profile = PURPOSE_PROFILES[purpose];
			const tier = COMPRESSION_TIERS[profile.defaultTier];

			assert.equal(profile.purpose, purpose);
			assert.ok(tier, `${purpose}: defaultTier ${profile.defaultTier} must exist`);
			assert.ok(profile.rawInputLimitBytes >= profile.outputCeilingBytes, `${purpose}: rawInputLimitBytes must be >= outputCeilingBytes`);
			assert.ok(profile.outputCeilingBytes >= profile.thumbnailCeilingBytes, `${purpose}: outputCeilingBytes must be >= thumbnailCeilingBytes`);
			assert.ok(profile.thumbnailCeilingBytes > 0, `${purpose}: thumbnailCeilingBytes must be positive`);
			assert.ok(profile.thumbnailWidth > 0 && profile.thumbnailWidth <= tier.maxDimension, `${purpose}: thumbnailWidth must fit in tier maxDimension`);
			assert.ok(profile.thumbnailHeight > 0 && profile.thumbnailHeight <= tier.maxDimension, `${purpose}: thumbnailHeight must fit in tier maxDimension`);
			assert.ok(profile.thumbnailQuality > 0 && profile.thumbnailQuality <= 1, `${purpose}: thumbnailQuality out of (0,1]`);
			assert.ok(profile.rateLimit.maxPerMinute > 0, `${purpose}: rateLimit.maxPerMinute must be positive`);
			assert.ok(profile.rateLimit.cooldownSeconds > 0, `${purpose}: rateLimit.cooldownSeconds must be positive`);
		}
	});

	it('matches key purpose-specific policy invariants', () => {
		assert.equal(PURPOSE_PROFILES.product_photo.defaultTier, 'minimal');
		assert.equal(PURPOSE_PROFILES.payment_proof.preserveTextDetail, true);
		assert.equal(PURPOSE_PROFILES.avatar.defaultTier, 'maximum');
		assert.ok(PURPOSE_PROFILES.avatar.thumbnailWidth <= 128);
	});
});

describe('uploadConfig SECURITY_INVARIANTS and PDF constants', () => {
	it('enforces safe raster MIME/extension allowlists and pixel guards', () => {
		const mimes = [...SECURITY_INVARIANTS.ALLOWED_MIME_TYPES];
		const exts = [...SECURITY_INVARIANTS.ALLOWED_EXTENSIONS];

		assert.deepEqual(mimes, ['image/jpeg', 'image/png', 'image/webp', 'image/avif']);
		assert.deepEqual(exts, ['.jpg', '.jpeg', '.png', '.webp', '.avif']);
		for (const banned of ['image/svg+xml', 'image/gif', 'application/pdf', 'text/html']) {
			assert.ok(!mimes.includes(banned), `Expected MIME ${banned} to be disallowed`);
		}
		assert.ok(SECURITY_INVARIANTS.MAX_DIMENSION * SECURITY_INVARIANTS.MAX_DIMENSION >= SECURITY_INVARIANTS.MAX_TOTAL_PIXELS);
		assert.equal(PDF_MAX_SIZE_BYTES, 25 * 1024 * 1024);
		assert.equal(PDF_DEFAULT_TIMEOUT_MS, 60_000);
	});
});

describe('imageValidator boundary and edge cases', () => {
	it('rejects empty (0-byte) and 11-byte truncated buffers with CORRUPTED_FILE', () => {
		for (const length of [0, 1, 8, 11]) {
			const res = validateImageMagicBytes(new Uint8Array(length));
			assert.equal(res.valid, false, `Expected ${length}-byte buffer to fail`);
			assert.equal(res.errorCode, 'CORRUPTED_FILE');
		}
	});

	it('accepts exact 12-byte boundary headers for JPEG, PNG, WebP, and AVIF', () => {
		const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
		const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
		const webp = asciiBytes('RIFF\x00\x00\x00\x00WEBP', 12);
		const avif = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66]);
		const avis = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x73]);

		assert.equal(validateImageMagicBytes(jpeg).valid, true);
		assert.equal(validateImageMagicBytes(png).valid, true);
		assert.equal(validateImageMagicBytes(webp).valid, true);
		assert.equal(validateImageMagicBytes(avif).valid, true);
		assert.equal(validateImageMagicBytes(avis).valid, true);
	});

	it('rejects corrupted JPEG/PNG/WebP/AVIF headers with INVALID_MAGIC_BYTES', () => {
		const badJpeg = new Uint8Array([0xff, 0xd8, 0x00, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
		const badPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0b, 0, 0, 0, 0]);
		const riffWave = asciiBytes('RIFF\x00\x00\x00\x00WAVE', 12);
		const ftypHeic = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63]);
		const ftypMp4 = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);

		for (const sample of [badJpeg, badPng, riffWave, ftypHeic, ftypMp4]) {
			const res = validateImageMagicBytes(sample);
			assert.equal(res.valid, false);
			assert.equal(res.errorCode, 'INVALID_MAGIC_BYTES');
		}
	});

	it('rejects GIF87a, GIF89a, and PDF headers in validateImageMagicBytes', () => {
		for (const header of ['GIF87a\x01\x00\x01\x00\x00\x00', 'GIF89a\x01\x00\x01\x00\x00\x00', '%PDF-1.7\n%âãÏÓ']) {
			const res = validateImageMagicBytes(asciiBytes(header, 16));
			assert.equal(res.valid, false, `Expected ${header.slice(0, 6)} to be rejected`);
			assert.equal(res.errorCode, 'INVALID_MAGIC_BYTES');
		}
	});

	it('handles oversized buffers by inspecting only leading magic bytes', () => {
		const bigValid = new Uint8Array(128 * 1024);
		bigValid.set([0xff, 0xd8, 0xff, 0xe0]);
		assert.equal(validateImageMagicBytes(bigValid).valid, true);

		const bigZero = new Uint8Array(128 * 1024);
		const res = validateImageMagicBytes(bigZero);
		assert.equal(res.valid, false);
		assert.equal(res.errorCode, 'INVALID_MAGIC_BYTES');
	});

	it('rejects uppercase and whitespace-padded script/SVG headers', () => {
		for (const payload of ['   <SVG width="10">', '\n<?XML version="1"?>', '<HTML>', '<SCRIPT>x</SCRIPT>']) {
			const res = validateImageMagicBytes(asciiBytes(payload, 32));
			assert.equal(res.valid, false, `Expected ${payload} to be rejected`);
			assert.equal(res.errorCode, 'UNSUPPORTED_FORMAT');
		}
	});

	it('rejects disallowed extension even when MIME type and magic bytes claim JPEG', async () => {
		const spoofedGif = new File(
			[new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])],
			'spoofed.gif',
			{ type: 'image/jpeg' }
		);
		await assert.rejects(
			() => processAndUploadImage({ file: spoofedGif, purpose: 'general' }, {}),
			(err) => err instanceof UploadPipelineError && err.code === 'PREFLIGHT_ERROR' && err.retryable === false
		);
	});
});
