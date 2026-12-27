import { PDF_DEFAULT_TIMEOUT_MS, PDF_MAX_SIZE_BYTES, PURPOSE_PROFILES } from './uploadConfig';
export class PdfValidationError extends Error {
    constructor(message) {
        super(message);
        this.name = 'PdfValidationError';
    }
}
function formatBytes(bytes) {
    if (bytes === 0)
        return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return `${parseFloat((bytes / Math.pow(k, i)).toFixed(1))} ${sizes[i]}`;
}
function buildResult(file, originalSize, purposeUsed, tierUsed, startTime, warning) {
    const savedBytes = Math.max(0, originalSize - file.size);
    const savedPercentage = originalSize > 0 ? Math.round((savedBytes / originalSize) * 100) : 0;
    return {
        primary: {
            file,
            blob: file,
            size: file.size,
            width: 0,
            height: 0,
            previewUrl: '',
            mimeType: 'application/pdf',
            ceilingMet: true,
            warning
        },
        tierUsed,
        purposeUsed,
        originalSize,
        totalSavedBytes: savedBytes,
        savedPercentage,
        ceilingMet: true,
        warning,
        durationMs: Math.round(performance.now() - startTime)
    };
}
function createAbortError(signal) {
    if (signal.reason instanceof Error)
        return signal.reason;
    const err = new Error('PDF compression aborted.');
    err.name = 'AbortError';
    return err;
}
function isAbortError(err) {
    return err instanceof Error && err.name === 'AbortError';
}
export async function compressPdfPipeline(rawFile, options = {}) {
    const startTime = performance.now();
    const purpose = options.purpose || 'general';
    const profile = PURPOSE_PROFILES[purpose] || PURPOSE_PROFILES.general;
    const tier = options.tier || profile.defaultTier || 'medium';
    const timeoutMs = options.timeoutMs ?? PDF_DEFAULT_TIMEOUT_MS;
    const signal = options.signal;
    if (signal?.aborted) {
        throw createAbortError(signal);
    }
    options.onStatus?.('validating', 0);
    if (rawFile.size === 0) {
        throw new PdfValidationError('Berkas PDF kosong (0 byte). Harap pilih berkas PDF yang valid.');
    }
    if (rawFile.size > PDF_MAX_SIZE_BYTES) {
        throw new PdfValidationError(`Ukuran PDF (${formatBytes(rawFile.size)}) melebihi batas maksimal (${formatBytes(PDF_MAX_SIZE_BYTES)}).`);
    }
    const headerBytes = new Uint8Array(await rawFile.slice(0, 5).arrayBuffer());
    const isPdfMagic = headerBytes.length === 5 &&
        headerBytes[0] === 0x25 && // %
        headerBytes[1] === 0x50 && // P
        headerBytes[2] === 0x44 && // D
        headerBytes[3] === 0x46 && // F
        headerBytes[4] === 0x2d; // -
    if (!isPdfMagic) {
        throw new PdfValidationError('Format berkas PDF tidak valid (header %PDF- tidak ditemukan).');
    }
    try {
        if (signal?.aborted) {
            throw createAbortError(signal);
        }
        options.onStatus?.('loading-engine', 5);
        const { compress } = await import('@quicktoolsone/pdf-compress');
        if (signal?.aborted) {
            throw createAbortError(signal);
        }
        options.onStatus?.('compressing', 10);
        const inputBuffer = await rawFile.arrayBuffer();
        if (signal?.aborted) {
            throw createAbortError(signal);
        }
        const compressionPromise = compress(inputBuffer, {
            preset: 'max',
            onProgress: (event) => {
                options.onStatus?.('compressing', event.progress);
            }
        });
        let timeoutId;
        let onAbort;
        const racers = [compressionPromise];
        racers.push(new Promise((_, reject) => {
            timeoutId = setTimeout(() => {
                reject(new Error(`PDF compression timed out after ${timeoutMs}ms`));
            }, timeoutMs);
        }));
        if (signal) {
            racers.push(new Promise((_, reject) => {
                if (signal.aborted) {
                    reject(createAbortError(signal));
                    return;
                }
                onAbort = () => reject(createAbortError(signal));
                signal.addEventListener('abort', onAbort, { once: true });
            }));
        }
        let result;
        try {
            result = await Promise.race(racers);
        }
        finally {
            if (timeoutId !== undefined) {
                clearTimeout(timeoutId);
            }
            if (signal && onAbort) {
                signal.removeEventListener('abort', onAbort);
            }
        }
        if (signal?.aborted) {
            throw createAbortError(signal);
        }
        const compressedBytes = result.pdf;
        if (compressedBytes.byteLength >= rawFile.size) {
            options.onStatus?.('done', 100);
            return buildResult(rawFile, rawFile.size, purpose, tier, startTime, 'Compressed PDF was not smaller than original; keeping original file.');
        }
        const compressedFile = new File([compressedBytes], rawFile.name, {
            type: 'application/pdf',
            lastModified: Date.now()
        });
        options.onStatus?.('done', 100);
        return buildResult(compressedFile, rawFile.size, purpose, tier, startTime, result.warning);
    }
    catch (err) {
        const message = err instanceof Error ? err.message : 'PDF compression failed';
        if (options.strict || isAbortError(err) || signal?.aborted) {
            throw err instanceof Error ? err : new Error(message);
        }
        console.warn('[pb-upload-pipeline] PDF compression fallback to original:', message);
        options.onStatus?.('done', 100);
        return buildResult(rawFile, rawFile.size, purpose, tier, startTime, message);
    }
}
//# sourceMappingURL=pdfCompressor.js.map