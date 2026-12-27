/**
 * Unified Image Upload Pipeline Core
 * Framework-agnostic single point of entry for all image uploads.
 * Handles rate limits, preflight checks, 5-tier compression, dual storage routing (R2 vs Supabase),
 * and safe error masking.
 */
import { PURPOSE_PROFILES, SECURITY_INVARIANTS } from './uploadConfig';
import { compressImagePipeline, formatFileSize } from './imageCompressor';
import { uploadToR2 } from './r2Client';
export class UploadPipelineError extends Error {
    code;
    retryable;
    constructor(message, code, retryable = true) {
        super(message);
        this.code = code;
        this.retryable = retryable;
        this.name = 'UploadPipelineError';
    }
}
// In-memory sliding window rate-limiter per purpose
const uploadTimestamps = new Map();
function checkRateLimit(purpose, profile) {
    const now = Date.now();
    const windowMs = (profile.rateLimit.cooldownSeconds || 60) * 1000;
    const history = uploadTimestamps.get(purpose) || [];
    const validHistory = history.filter((ts) => now - ts < windowMs);
    if (validHistory.length >= profile.rateLimit.maxPerMinute) {
        const oldestValid = validHistory[0];
        const remainingSeconds = Math.ceil((windowMs - (now - oldestValid)) / 1000);
        throw new UploadPipelineError(`Batas kecepatan unggah tercapai (${profile.rateLimit.maxPerMinute} foto/menit). Harap tunggu ${remainingSeconds} detik sebelum mencoba lagi.`, 'RATE_LIMIT_EXCEEDED', true);
    }
    validHistory.push(now);
    uploadTimestamps.set(purpose, validHistory);
}
function isAbortError(err, signal) {
    if (signal?.aborted)
        return true;
    if (err instanceof UploadPipelineError && err.code === 'ABORTED')
        return true;
    return (typeof err === 'object' &&
        err !== null &&
        'name' in err &&
        err.name === 'AbortError');
}
/**
 * Sanitizes errors to prevent exposing internal paths, credentials, or server internals.
 */
export function sanitizeErrorMessage(rawMessage) {
    if (!rawMessage)
        return 'Gagal memproses berkas gambar.';
    return rawMessage
        .replace(/[\/\\][a-zA-Z0-9_\-\.\/\\:]+/g, '[protected-path]')
        .replace(/relation "[^"]+"/g, 'data store')
        .replace(/key "[^"]+"/g, 'identifier');
}
/**
 * Executes full image compression and dual-storage upload pipeline.
 */
export async function processAndUploadImage(options, env) {
    const { file, purpose, tier, targetId, onProgress, signal } = options;
    const activeUserId = options.userId ?? env.activeUserId ?? 'anonymous';
    const profile = PURPOSE_PROFILES[purpose] || PURPOSE_PROFILES.general;
    // Stage 1: Preflight Check
    onProgress?.(5, 'preflight');
    if (signal?.aborted) {
        throw new UploadPipelineError('Unggah dibatalkan oleh pengguna.', 'ABORTED', false);
    }
    if (file.size > profile.rawInputLimitBytes) {
        throw new UploadPipelineError(`Ukuran file (${formatFileSize(file.size)}) melebihi batas yang diizinkan (${formatFileSize(profile.rawInputLimitBytes)}).`, 'PREFLIGHT_ERROR', false);
    }
    const extLower = '.' + (file.name.split('.').pop() || '').toLowerCase();
    if (!SECURITY_INVARIANTS.ALLOWED_EXTENSIONS.includes(extLower)) {
        throw new UploadPipelineError(`Format ekstensi '${extLower}' tidak diizinkan. Hanya format JPG, PNG, WebP, dan AVIF yang diperbolehkan.`, 'PREFLIGHT_ERROR', false);
    }
    checkRateLimit(purpose, profile);
    // Stage 2: Compression Engine
    onProgress?.(25, 'compressing');
    const compressionResult = options.precompressedResult
        ? options.precompressedResult
        : await compressImagePipeline(file, {
            tier,
            purpose,
            signal
        });
    const primaryArtifact = compressionResult.primary;
    // Hard backstop limit
    const hardCeilingLimit = Math.min(profile.rawInputLimitBytes, Math.max(profile.outputCeilingBytes * 2.5, 4 * 1024 * 1024));
    if (primaryArtifact.size > hardCeilingLimit) {
        throw new UploadPipelineError(`Berkas hasil kompresi (${formatFileSize(primaryArtifact.size)}) melebihi batas penyimpanan absolut (${formatFileSize(hardCeilingLimit)}).`, 'CEILING_EXCEEDED', true);
    }
    // Stage 3: Secure Object Storage Upload
    onProgress?.(55, 'uploading');
    if (signal?.aborted) {
        throw new UploadPipelineError('Unggah dibatalkan oleh pengguna.', 'ABORTED', false);
    }
    const uniqueToken = crypto.randomUUID();
    const sanitizedUserId = String(activeUserId).replace(/[^a-zA-Z0-9_-]/g, '_');
    const safeFeature = purpose.replace(/[^a-zA-Z0-9_-]/g, '_');
    const ext = primaryArtifact.mimeType === 'image/webp' ? 'webp' : 'jpg';
    // Dual Storage Strategy:
    // 1. Sensitive / Private assets (payment_proof) -> Supabase Storage (erp-internal-vault) with signed URLs.
    // 2. Public assets (chat_image, product_photo, community_post, avatar, etc.) -> Cloudflare R2 with permanent CDN URLs.
    const isChat = purpose === 'chat_image';
    const isPayment = purpose === 'payment_proof';
    const isSensitive = isPayment;
    const targetBucket = isSensitive ? 'erp-internal-vault' : (env.r2?.bucket || 'pwa-media-public');
    const visibility = isSensitive ? 'private' : 'public';
    let storagePath;
    let thumbStoragePath;
    if (isChat) {
        const threadFolder = (options.targetId || 'general').replace(/[^a-zA-Z0-9_-]/g, '_');
        storagePath = `uploads/chat_attachment/${threadFolder}/${sanitizedUserId}/${uniqueToken}_${Date.now()}.${ext}`;
        thumbStoragePath = compressionResult.thumbnail
            ? `uploads/chat_attachment/${threadFolder}/${sanitizedUserId}/thumb_${uniqueToken}_${Date.now()}.${ext}`
            : undefined;
    }
    else {
        storagePath = `uploads/${safeFeature}/${sanitizedUserId}/${uniqueToken}_${Date.now()}.${ext}`;
        thumbStoragePath = compressionResult.thumbnail
            ? `uploads/${safeFeature}/${sanitizedUserId}/thumb_${uniqueToken}_${Date.now()}.${ext}`
            : undefined;
    }
    try {
        let primaryUrl = '';
        let thumbnailUrl = '';
        if (isSensitive) {
            if (!env.supabase) {
                throw new UploadPipelineError('Supabase client is required for private vault asset uploads.', 'STORAGE_ERROR', false);
            }
            const headerKey = env.zeroTrustHeader || 'X-Upload-Pipeline-Verified';
            const { error: uploadError } = await env.supabase.storage
                .from(targetBucket)
                .upload(storagePath, primaryArtifact.blob, {
                contentType: primaryArtifact.mimeType,
                cacheControl: '3600',
                upsert: false,
                headers: { [headerKey]: 'verified' }
            });
            if (uploadError) {
                throw new UploadPipelineError('Gagal mengunggah bukti pembayaran: ' + sanitizeErrorMessage(uploadError.message), 'STORAGE_ERROR', true);
            }
            onProgress?.(80, 'uploading');
            if (thumbStoragePath && compressionResult.thumbnail) {
                await env.supabase.storage
                    .from(targetBucket)
                    .upload(thumbStoragePath, compressionResult.thumbnail.blob, {
                    contentType: compressionResult.thumbnail.mimeType,
                    cacheControl: '3600',
                    upsert: false,
                    headers: { [headerKey]: 'verified' }
                });
            }
            onProgress?.(95, 'finalizing');
            const { data: signedData } = await env.supabase.storage
                .from(targetBucket)
                .createSignedUrl(storagePath, 60 * 60 * 24 * 7); // 7 days active token
            primaryUrl = signedData?.signedUrl || '';
            if (thumbStoragePath) {
                const { data: thumbSignedData } = await env.supabase.storage
                    .from(targetBucket)
                    .createSignedUrl(thumbStoragePath, 60 * 60 * 24 * 7);
                thumbnailUrl = thumbSignedData?.signedUrl || primaryUrl;
            }
            else {
                thumbnailUrl = primaryUrl;
            }
        }
        else {
            // Public asset -> Cloudflare Pages Serverless Upload Endpoint (/api/upload)
            const uploadEndpoint = env.uploadEndpoint || '/api/upload';
            let uploadSuccessful = false;
            try {
                const uploadRes = await fetch(uploadEndpoint, {
                    method: 'POST',
                    headers: {
                        'x-storage-path': storagePath,
                        'content-type': primaryArtifact.mimeType
                    },
                    body: primaryArtifact.blob,
                    signal
                });
                if (uploadRes.ok) {
                    const data = (await uploadRes.json());
                    if (data?.publicUrl) {
                        primaryUrl = data.publicUrl;
                        uploadSuccessful = true;
                    }
                }
            }
            catch (fetchErr) {
                if (isAbortError(fetchErr, signal)) {
                    throw new UploadPipelineError('Unggah dibatalkan oleh pengguna.', 'ABORTED', false);
                }
                console.warn('[UploadPipeline] /api/upload gateway notice:', fetchErr);
            }
            // Fallback to direct client R2 if direct credentials were provided (e.g. offline dev with keys)
            if (!uploadSuccessful) {
                if (env.r2?.accessKeyId && env.r2?.secretAccessKey) {
                    const r2Res = await uploadToR2(storagePath, primaryArtifact.blob, primaryArtifact.mimeType, env.r2, { signal });
                    primaryUrl = r2Res.publicUrl;
                }
                else {
                    throw new UploadPipelineError('Gagal mengunggah foto ke server Cloudflare. Pastikan koneksi internet stabil.', 'NETWORK_ERROR', true);
                }
            }
            onProgress?.(80, 'uploading');
            if (thumbStoragePath && compressionResult.thumbnail) {
                let thumbUploaded = false;
                try {
                    const thumbRes = await fetch(uploadEndpoint, {
                        method: 'POST',
                        headers: {
                            'x-storage-path': thumbStoragePath,
                            'content-type': compressionResult.thumbnail.mimeType
                        },
                        body: compressionResult.thumbnail.blob,
                        signal
                    });
                    if (thumbRes.ok) {
                        const data = (await thumbRes.json());
                        if (data?.publicUrl) {
                            thumbnailUrl = data.publicUrl;
                            thumbUploaded = true;
                        }
                    }
                }
                catch (thumbErr) {
                    if (isAbortError(thumbErr, signal)) {
                        throw new UploadPipelineError('Unggah dibatalkan oleh pengguna.', 'ABORTED', false);
                    }
                }
                if (!thumbUploaded) {
                    if (env.r2?.accessKeyId && env.r2?.secretAccessKey) {
                        const r2ThumbRes = await uploadToR2(thumbStoragePath, compressionResult.thumbnail.blob, compressionResult.thumbnail.mimeType, env.r2, { signal });
                        thumbnailUrl = r2ThumbRes.publicUrl;
                    }
                    else {
                        thumbnailUrl = primaryUrl;
                    }
                }
            }
            else {
                thumbnailUrl = primaryUrl;
            }
            onProgress?.(95, 'finalizing');
        }
        // Audit Log into media_assets registry (Non-blocking)
        if (env.supabase?.from) {
            try {
                await env.supabase.from('media_assets').insert({
                    bucket_id: targetBucket,
                    storage_path: storagePath,
                    file_name: file.name,
                    mime_type: primaryArtifact.mimeType,
                    byte_size: primaryArtifact.size,
                    visibility,
                    entity_type: purpose,
                    entity_id: targetId || null,
                    uploaded_by: activeUserId
                });
            }
            catch (auditErr) {
                console.warn('Audit media_assets notice:', auditErr);
            }
        }
        onProgress?.(100, 'finalizing');
        return {
            success: true,
            url: primaryUrl,
            thumbnailUrl,
            width: primaryArtifact.width,
            height: primaryArtifact.height,
            size: primaryArtifact.size,
            originalSize: compressionResult.originalSize,
            savedPercentage: compressionResult.savedPercentage,
            mimeType: primaryArtifact.mimeType,
            tierUsed: compressionResult.tierUsed,
            purposeUsed: purpose,
            storagePath,
            thumbnailStoragePath: thumbStoragePath,
            qualityReached: compressionResult.qualityReached,
            warning: compressionResult.warning
        };
    }
    catch (err) {
        if (err instanceof UploadPipelineError)
            throw err;
        if (isAbortError(err, signal)) {
            throw new UploadPipelineError('Unggah dibatalkan oleh pengguna.', 'ABORTED', false);
        }
        throw new UploadPipelineError(sanitizeErrorMessage(err?.message || 'Terjadi kesalahan jaringan saat mengunggah foto.'), 'NETWORK_ERROR', true);
    }
}
/**
 * Factory to create an upload pipeline instance bound to specific environment configuration.
 */
export function createUploadPipeline(env) {
    return {
        processAndUploadImage: (options) => processAndUploadImage(options, env),
        getSignedAssetUrl: async (bucket, path, expiresInSeconds = 3600) => {
            if (!path)
                return '';
            if (path.startsWith('http://') || path.startsWith('https://') || path.startsWith('data:')) {
                return path;
            }
            if (!env.supabase)
                return '';
            try {
                const { data, error } = await env.supabase.storage.from(bucket).createSignedUrl(path, expiresInSeconds);
                if (error || !data?.signedUrl)
                    return '';
                return data.signedUrl;
            }
            catch (e) {
                console.warn('Failed to generate signed url:', e);
                return '';
            }
        }
    };
}
//# sourceMappingURL=uploadPipeline.js.map