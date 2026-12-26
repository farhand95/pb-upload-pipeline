import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import {
	processAndUploadImage,
	PURPOSE_PROFILES,
	COMPRESSION_TIERS
} from '../dist/index.js';

const originalFetch = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = originalFetch;
});

function makePrecompressed(overrides = {}) {
	const mimeType = overrides.mimeType ?? 'image/webp';
	const blob = new Blob([new Uint8Array(64)], { type: mimeType });
	const file = new File([blob], mimeType === 'image/webp' ? 'photo.webp' : 'photo.jpg', { type: mimeType });
	const thumbnail = overrides.thumbnail === undefined
		? undefined
		: overrides.thumbnail;
	return {
		primary: {
			file,
			blob,
			size: 64,
			width: 800,
			height: 600,
			previewUrl: '',
			mimeType,
			ceilingMet: true,
			...overrides.primary
		},
		thumbnail,
		tierUsed: overrides.tierUsed ?? 'medium',
		purposeUsed: overrides.purposeUsed ?? 'general',
		originalSize: overrides.originalSize ?? 256,
		totalSavedBytes: overrides.totalSavedBytes ?? 192,
		savedPercentage: overrides.savedPercentage ?? 75,
		ceilingMet: true,
		durationMs: 12,
		qualityReached: overrides.qualityReached,
		warning: overrides.warning
	};
}

function makeThumb(mimeType = 'image/webp') {
	const blob = new Blob([new Uint8Array(16)], { type: mimeType });
	const file = new File([blob], 'thumb.webp', { type: mimeType });
	return {
		file,
		blob,
		size: 16,
		width: 192,
		height: 192,
		previewUrl: '',
		mimeType,
		ceilingMet: true
	};
}

function makeFakeSupabase({ signedUrls = {}, auditSink = [], uploadSink = [] } = {}) {
	return {
		storage: {
			from: (bucket) => ({
				upload: async (path, body, options) => {
					uploadSink.push({ bucket, path, body, options });
					return { data: { path }, error: null };
				},
				createSignedUrl: async (path, expiresIn) => {
					if (path in signedUrls) {
						return { data: signedUrls[path], error: null };
					}
					return {
						data: { signedUrl: `https://signed.example.test/${bucket}/${path}?exp=${expiresIn}` },
						error: null
					};
				},
				getPublicUrl: (path) => ({
					data: { publicUrl: `https://public.example.test/${bucket}/${path}` }
				})
			})
		},
		from: (table) => ({
			insert: async (values) => {
				auditSink.push({ table, values });
				return { error: null };
			}
		})
	};
}

describe('PURPOSE_PROFILES tier defaults', () => {
	it('maps each purpose to its expected default tier and valid COMPRESSION_TIERS entry', () => {
		const expected = {
			chat_image: 'medium',
			product_photo: 'minimal',
			community_post: 'medium',
			product_review: 'medium',
			payment_proof: 'medium',
			avatar: 'maximum',
			general: 'medium'
		};

		for (const [purpose, expectedTier] of Object.entries(expected)) {
			const profile = PURPOSE_PROFILES[purpose];
			assert.ok(profile, `Missing profile for ${purpose}`);
			assert.equal(profile.defaultTier, expectedTier, `${purpose} defaultTier mismatch`);
			assert.ok(COMPRESSION_TIERS[profile.defaultTier], `Unknown tier ${profile.defaultTier}`);
			assert.ok(profile.rawInputLimitBytes > 0);
			assert.ok(profile.outputCeilingBytes > 0);
			assert.ok(profile.rateLimit.maxPerMinute > 0);
		}
	});
});

describe('uploadPipeline storage routing (R2 vs Supabase)', () => {
	it('routes payment_proof to Supabase erp-internal-vault with private audit record and signed URL', async () => {
		const uploadSink = [];
		const auditSink = [];
		const supabase = makeFakeSupabase({ uploadSink, auditSink });

		globalThis.fetch = async () => {
			throw new Error('fetch must not be called for sensitive payment_proof uploads');
		};

		const result = await processAndUploadImage(
			{
				file: new File([new Uint8Array(32)], 'receipt.png', { type: 'image/png' }),
				purpose: 'payment_proof',
				userId: 'user/42@test',
				targetId: 'ORD-99',
				precompressedResult: makePrecompressed({ purposeUsed: 'payment_proof', thumbnail: makeThumb() })
			},
			{ supabase, zeroTrustHeader: 'X-Custom-Verified' }
		);

		assert.equal(result.success, true);
		assert.equal(uploadSink.length, 2);
		assert.equal(uploadSink[0].bucket, 'erp-internal-vault');
		assert.equal(uploadSink[0].options.headers['X-Custom-Verified'], 'verified');
		assert.match(result.storagePath, /^uploads\/payment_proof\/user_42_test\/.+\.webp$/);
		assert.match(result.thumbnailStoragePath, /^uploads\/payment_proof\/user_42_test\/thumb_.+\.webp$/);
		assert.match(result.url, /^https:\/\/signed\.example\.test\/erp-internal-vault\//);
		assert.match(result.thumbnailUrl, /thumb_/);

		assert.equal(auditSink.length, 1);
		assert.equal(auditSink[0].table, 'media_assets');
		assert.equal(auditSink[0].values.bucket_id, 'erp-internal-vault');
		assert.equal(auditSink[0].values.visibility, 'private');
		assert.equal(auditSink[0].values.entity_id, 'ORD-99');
	});

	it('falls back thumbnailUrl to primaryUrl when Supabase thumbnail signedUrl is unavailable', async () => {
		const uploadSink = [];
		const supabase = {
			storage: {
				from: () => ({
					upload: async (path, body, options) => {
						uploadSink.push({ path, body, options });
						return { data: { path }, error: null };
					},
					createSignedUrl: async (path) => {
						if (path.includes('thumb_')) {
							return { data: null, error: null };
						}
						return { data: { signedUrl: 'https://signed.example.test/primary.webp' }, error: null };
					},
					getPublicUrl: (path) => ({ data: { publicUrl: path } })
				})
			}
		};

		const result = await processAndUploadImage(
			{
				file: new File([new Uint8Array(32)], 'slip.jpg', { type: 'image/jpeg' }),
				purpose: 'payment_proof',
				precompressedResult: makePrecompressed({ purposeUsed: 'payment_proof', thumbnail: makeThumb() })
			},
			{ supabase }
		);

		assert.equal(result.url, 'https://signed.example.test/primary.webp');
		assert.equal(result.thumbnailUrl, 'https://signed.example.test/primary.webp');
		assert.equal(uploadSink.length, 2);
	});

	it('routes product_photo to Cloudflare upload endpoint with custom R2 bucket in audit log', async () => {
		const auditSink = [];
		const fetched = [];
		const supabase = makeFakeSupabase({ auditSink });

		globalThis.fetch = async (url, init) => {
			fetched.push({ url, path: init.headers['x-storage-path'], contentType: init.headers['content-type'] });
			const isThumb = init.headers['x-storage-path'].includes('thumb_');
			return new Response(
				JSON.stringify({ publicUrl: isThumb ? 'https://cdn.pb.test/thumb.webp' : 'https://cdn.pb.test/main.webp' }),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			);
		};

		const result = await processAndUploadImage(
			{
				file: new File([new Uint8Array(32)], 'chair.jpg', { type: 'image/jpeg' }),
				purpose: 'product_photo',
				userId: 'admin-1',
				targetId: 'SKU-123',
				precompressedResult: makePrecompressed({
					purposeUsed: 'product_photo',
					tierUsed: 'minimal',
					thumbnail: makeThumb()
				})
			},
			{
				supabase,
				uploadEndpoint: 'https://upload.pb.test/api/upload',
				r2: {
					accountId: 'acc',
					accessKeyId: '',
					secretAccessKey: '',
					bucket: 'custom-public-bucket',
					publicDomain: 'https://cdn.pb.test'
				}
			}
		);

		assert.equal(fetched.length, 2);
		assert.equal(fetched[0].url, 'https://upload.pb.test/api/upload');
		assert.match(fetched[0].path, /^uploads\/product_photo\/admin-1\/.+\.webp$/);
		assert.match(fetched[1].path, /^uploads\/product_photo\/admin-1\/thumb_.+\.webp$/);
		assert.equal(result.url, 'https://cdn.pb.test/main.webp');
		assert.equal(result.thumbnailUrl, 'https://cdn.pb.test/thumb.webp');
		assert.equal(auditSink[0].values.bucket_id, 'custom-public-bucket');
		assert.equal(auditSink[0].values.visibility, 'public');
	});

	it('falls back thumbnailUrl to primaryUrl on public gateway thumbnail failure without R2 creds', async () => {
		globalThis.fetch = async (_url, init) => {
			if (init.headers['x-storage-path'].includes('thumb_')) {
				return new Response('boom', { status: 500 });
			}
			return new Response(
				JSON.stringify({ publicUrl: 'https://cdn.pb.test/only-main.webp' }),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			);
		};

		const result = await processAndUploadImage(
			{
				file: new File([new Uint8Array(32)], 'review.jpg', { type: 'image/jpeg' }),
				purpose: 'product_review',
				precompressedResult: makePrecompressed({ purposeUsed: 'product_review', thumbnail: makeThumb() })
			},
			{}
		);

		assert.equal(result.url, 'https://cdn.pb.test/only-main.webp');
		assert.equal(result.thumbnailUrl, 'https://cdn.pb.test/only-main.webp');
	});
});

describe('uploadPipeline targetId sanitization and precompressedResult reuse', () => {
	it('sanitizes chat_image targetId into safe threadFolder and defaults empty targetId to general', async () => {
		const seenPaths = [];
		globalThis.fetch = async (_url, init) => {
			seenPaths.push(init.headers['x-storage-path']);
			return new Response(
				JSON.stringify({ publicUrl: 'https://cdn.pb.test/chat.webp' }),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			);
		};

		await processAndUploadImage(
			{
				file: new File([new Uint8Array(16)], 'msg1.jpg', { type: 'image/jpeg' }),
				purpose: 'chat_image',
				targetId: '../thread/id:99?x=1',
				userId: 'cust 1',
				precompressedResult: makePrecompressed({ purposeUsed: 'chat_image' })
			},
			{}
		);

		await processAndUploadImage(
			{
				file: new File([new Uint8Array(16)], 'msg2.jpg', { type: 'image/jpeg' }),
				purpose: 'chat_image',
				userId: 'cust 1',
				precompressedResult: makePrecompressed({ purposeUsed: 'chat_image' })
			},
			{}
		);

		assert.match(seenPaths[0], /^uploads\/chat_attachment\/___thread_id_99_x_1\/cust_1\/.+\.webp$/);
		assert.match(seenPaths[1], /^uploads\/chat_attachment\/general\/cust_1\/.+\.webp$/);
	});

	it('reuses precompressedResult directly without re-compressing and preserves metadata', async () => {
		globalThis.fetch = async () =>
			new Response(
				JSON.stringify({ publicUrl: 'https://cdn.pb.test/reused.jpg' }),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			);

		// Intentionally non-image bytes: if compressImagePipeline ran, it would throw on magic bytes.
		const dummyFile = new File([new Uint8Array([0x00, 0x01, 0x02])], 'avatar.jpg', { type: 'image/jpeg' });
		const precompressed = makePrecompressed({
			mimeType: 'image/jpeg',
			tierUsed: 'maximum',
			purposeUsed: 'avatar',
			originalSize: 1024,
			totalSavedBytes: 960,
			savedPercentage: 93.75,
			qualityReached: 0.55,
			warning: 'near floor',
			primary: { width: 128, height: 128, size: 64 }
		});

		const result = await processAndUploadImage(
			{
				file: dummyFile,
				purpose: 'avatar',
				precompressedResult: precompressed
			},
			{}
		);

		assert.equal(result.success, true);
		assert.equal(result.mimeType, 'image/jpeg');
		assert.match(result.storagePath, /\.jpg$/);
		assert.equal(result.width, 128);
		assert.equal(result.height, 128);
		assert.equal(result.size, 64);
		assert.equal(result.originalSize, 1024);
		assert.equal(result.savedPercentage, 93.75);
		assert.equal(result.tierUsed, 'maximum');
		assert.equal(result.qualityReached, 0.55);
		assert.equal(result.warning, 'near floor');
		assert.equal(result.thumbnailUrl, result.url);
		assert.equal(result.thumbnailStoragePath, undefined);
	});
});
