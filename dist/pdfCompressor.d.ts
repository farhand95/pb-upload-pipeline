import type { CompressPipelineOptions, CompressionPipelineResult } from './imageCompressor';
export type CompressionStatus = 'validating' | 'loading-engine' | 'compressing' | 'done';
export declare class PdfValidationError extends Error {
    constructor(message: string);
}
export declare function compressPdfPipeline(rawFile: File, options?: CompressPipelineOptions): Promise<CompressionPipelineResult>;
//# sourceMappingURL=pdfCompressor.d.ts.map