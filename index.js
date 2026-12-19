'use strict'

const { Transform } = require('node:stream')

const bindings = require('./bindings.js')

class FrameTransform extends Transform {
  #codec
  #resume

  constructor(compress, options) {
    super()
    this.#codec = new bindings.FrameStream(compress, options)
  }

  _transform(chunk, encoding, callback) {
    this.#process(chunk).then(() => callback(), callback)
  }

  async #process(chunk) {
    let offset = 0
    while (offset < chunk.length && !this.destroyed) {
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
    this.#codec.update().then(({ output }) => callback(null, output), callback)
  }

  _destroy(error, callback) {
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
exports.createDecompressStream = () => new FrameTransform(false)
