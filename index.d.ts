import type { Transform, TransformOptions } from 'node:stream'

import type { FrameCompressOptions } from './bindings'

export {
  compress,
  compressSync,
  uncompress,
  uncompressSync,
  compressFrame,
  compressFrameSync,
  decompressFrame,
  decompressFrameSync,
  type FrameCompressOptions,
} from './bindings'

export interface CompressStreamOptions extends TransformOptions, FrameCompressOptions {}

/** Encode a single LZ4 frame in 64 KiB blocks. */
export declare function createCompressStream(options?: CompressStreamOptions): Transform

/** Decode zero or more consecutive LZ4 frames. */
export declare function createDecompressStream(options?: TransformOptions): Transform
