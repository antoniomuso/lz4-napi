import type { Transform } from 'node:stream'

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

/** Encode a single LZ4 frame in 64 KiB blocks. */
export declare function createCompressStream(options?: FrameCompressOptions): Transform

/** Decode one or more consecutive LZ4 frames. */
export declare function createDecompressStream(): Transform
