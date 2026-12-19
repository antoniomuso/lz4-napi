'use strict'

const { Transform } = require('node:stream')

const bindings = require('./bindings.js')

class FrameTransform extends Transform {
  #codec
  #resume

  constructor(compress, options) {
    const codecOptions =
      compress && options != null
        ? { contentChecksum: options.contentChecksum, blockChecksums: options.blockChecksums }
        : undefined
    const codec = new bindings.FrameStream(compress, codecOptions)
    try {
      super(options)
    } catch (err) {
      codec.close()
      throw err
    }
    if (this.destroyed) {
      codec.close()
    } else {
      this.#codec = codec
    }
  }

  _transform(chunk, encoding, callback) {
    const input = typeof chunk === 'string' ? Buffer.from(chunk, encoding) : chunk
    this.#process(input).then(() => callback(), callback)
  }

  async #process(chunk) {
    let offset = 0
    while (offset < chunk.length && !this.destroyed && this.#codec) {
      const { consumed, output } = await this.#codec.update(chunk.subarray(offset))
      if (this.destroyed) return
      offset += consumed

      // One compressed input chunk can expand into many blocks. Transform
      // handles backpressure between writes, we also pause within a write.
      if (output.length && !this.push(output) && offset < chunk.length && !this.destroyed) {
        await new Promise((resolve) => {
          this.#resume = resolve
        })
      }
    }
  }

  _read(size) {
    const resume = this.#resume
    this.#resume = undefined
    resume?.()
    super._read(size)
  }

  _flush(callback) {
    if (!this.#codec || this.destroyed) {
      callback()
      return
    }
    this.#codec.update().then(
      ({ output }) => {
        if (!this.destroyed) callback(null, output.length ? output : undefined)
      },
      (err) => {
        if (!this.destroyed) callback(err)
      },
    )
  }

  _destroy(error, callback) {
    this.#codec?.close()
    this.#codec = undefined
    this.#resume?.()
    this.#resume = undefined
    callback(error)
  }
}

exports.compress = bindings.compress
exports.compressSync = bindings.compressSync
exports.uncompress = bindings.uncompress
exports.uncompressSync = bindings.uncompressSync
exports.compressFrame = bindings.compressFrame
exports.compressFrameSync = bindings.compressFrameSync
exports.decompressFrame = bindings.decompressFrame
exports.decompressFrameSync = bindings.decompressFrameSync
exports.createCompressStream = (options) => new FrameTransform(true, options)
exports.createDecompressStream = (options) => new FrameTransform(false, options)
