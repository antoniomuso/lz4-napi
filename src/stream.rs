use std::io::{BufRead, Cursor, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use lz4_flex::frame::{BlockSize, FrameDecoder, FrameEncoder};
use napi::bindgen_prelude::{AsyncTask, Buffer, Uint8Array};
use napi::{Env, Error, Result, Task};

use crate::{frame_info_from_options, FrameCompressOptions};

const BLOCK_SIZE: usize = 64 * 1024;

struct Encoder {
  writer: FrameEncoder<Vec<u8>>,
  buffered: usize,
}

impl Encoder {
  fn update(&mut self, input: &mut &[u8]) -> Result<Vec<u8>> {
    if input.is_empty() {
      return Ok(Vec::new());
    }
    let count = input.len().min(BLOCK_SIZE - self.buffered);
    self.writer.write_all(&input[..count])?;
    *input = &input[count..];
    self.buffered += count;
    if self.buffered == BLOCK_SIZE {
      self.writer.flush()?;
      self.buffered = 0;
    }
    Ok(std::mem::take(self.writer.get_mut()))
  }
}

struct Frame {
  header_len: usize,
  flags: u8,
  max_block: usize,
}

struct Decoder {
  reader: FrameDecoder<Cursor<Vec<u8>>>,
  frame: Option<Frame>,
}

// Only expose complete blocks to the blocking Read implementation. A short
// read inside a header or payload would consume bytes we cannot replay.
fn collect_until(buf: &mut Vec<u8>, input: &mut &[u8], target: usize) -> bool {
  let count = target.saturating_sub(buf.len()).min(input.len());
  buf.extend_from_slice(&input[..count]);
  *input = &input[count..];
  buf.len() >= target
}

impl Decoder {
  fn new() -> Self {
    Self {
      reader: FrameDecoder::new(Cursor::new(Vec::new())),
      frame: None,
    }
  }

  fn is_at_frame_boundary(&self) -> bool {
    self.frame.is_none() && self.reader.get_ref().get_ref().is_empty()
  }

  fn update(&mut self, input: &mut &[u8]) -> Result<Vec<u8>> {
    if input.is_empty() {
      return Ok(Vec::new());
    }
    let buf = self.reader.get_mut().get_mut();
    // The first block includes the frame descriptor. Validate the descriptor
    // fields we need to frame blocks so malformed headers fail fast instead of
    // buffering up to 4 MiB; lz4_flex validates the header and data checksums.
    if self.frame.is_none() {
      if !collect_until(buf, input, 7) {
        return Ok(Vec::new());
      }
      if buf[..4] != [0x04, 0x22, 0x4d, 0x18] {
        return Err(Error::from_reason("Invalid LZ4 frame magic"));
      }
      let flags = buf[4];
      if flags & 0xc0 != 0x40 {
        return Err(Error::from_reason("Unsupported LZ4 frame version"));
      }
      if flags & 0x02 != 0 || buf[5] & 0x8f != 0 {
        return Err(Error::from_reason("Invalid LZ4 frame header"));
      }
      if flags & 1 != 0 {
        return Err(Error::from_reason("LZ4 frame dictionaries are unsupported"));
      }
      let max_block = match (buf[5] >> 4) & 7 {
        4 => 64 * 1024,
        5 => 256 * 1024,
        6 => 1024 * 1024,
        7 => 4 * 1024 * 1024,
        _ => return Err(Error::from_reason("Invalid LZ4 block size")),
      };
      self.frame = Some(Frame {
        flags,
        max_block,
        header_len: if flags & 0x08 != 0 { 15 } else { 7 },
      });
    }
    let frame = self.frame.as_mut().unwrap();
    let prefix = frame.header_len + 4;
    if !collect_until(buf, input, prefix) {
      return Ok(Vec::new());
    }
    let word = u32::from_le_bytes(buf[frame.header_len..prefix].try_into().unwrap());
    let size = (word & 0x7fff_ffff) as usize;
    if size > frame.max_block {
      return Err(Error::from_reason("LZ4 block exceeds frame block size"));
    }
    // A zero length with the uncompressed bit set is a valid empty block.
    let end = word == 0;
    let checksum_flag = if end { 0x04 } else { 0x10 };
    let checksum_size = if frame.flags & checksum_flag != 0 {
      4
    } else {
      0
    };
    if !collect_until(buf, input, prefix + size + checksum_size) {
      return Ok(Vec::new());
    }

    let chunk = self.reader.fill_buf()?;
    let mut output = chunk.to_vec();
    self.reader.consume(output.len());
    while (self.reader.get_ref().position() as usize) < self.reader.get_ref().get_ref().len() {
      let before = self.reader.get_ref().position();
      let next = self.reader.fill_buf()?;
      let len = next.len();
      output.extend_from_slice(next);
      self.reader.consume(len);
      if len == 0 && self.reader.get_ref().position() == before {
        return Err(Error::from_reason("Incomplete LZ4 block decode"));
      }
    }
    if end {
      *self = Self::new();
    } else {
      frame.header_len = 0;
      self.reader.get_mut().set_position(0);
      self.reader.get_mut().get_mut().clear();
    }
    Ok(output)
  }
}

enum Codec {
  Encode(Encoder),
  Decode(Decoder),
}

struct StreamState {
  codec: Mutex<Option<Codec>>,
  closed: AtomicBool,
}

#[napi]
pub struct FrameStream {
  state: Arc<StreamState>,
}

#[napi]
impl FrameStream {
  #[napi(constructor)]
  pub fn new(compress: bool, options: Option<FrameCompressOptions>) -> Self {
    let codec = if compress {
      let info = frame_info_from_options(options).block_size(BlockSize::Max64KB);
      Codec::Encode(Encoder {
        writer: FrameEncoder::with_frame_info(info, Vec::new()),
        buffered: 0,
      })
    } else {
      Codec::Decode(Decoder::new())
    };
    Self {
      state: Arc::new(StreamState {
        codec: Mutex::new(Some(codec)),
        closed: AtomicBool::new(false),
      }),
    }
  }

  #[napi(ts_return_type = "Promise<StreamStep>")]
  pub fn update(&self, input: Option<Uint8Array>) -> AsyncTask<StreamTask> {
    AsyncTask::new(StreamTask {
      state: Arc::clone(&self.state),
      input,
    })
  }

  #[napi]
  pub fn close(&self) {
    self.state.closed.store(true, Ordering::SeqCst);
    if let Ok(mut guard) = self.state.codec.try_lock() {
      guard.take();
    }
  }
}

pub struct StreamTask {
  state: Arc<StreamState>,
  input: Option<Uint8Array>,
}

#[napi(object)]
pub struct StreamStep {
  pub consumed: u32,
  pub output: Buffer,
}

#[napi]
impl Task for StreamTask {
  type Output = (u32, Vec<u8>);
  type JsValue = StreamStep;

  fn compute(&mut self) -> Result<Self::Output> {
    let mut guard = self
      .state
      .codec
      .lock()
      .map_err(|_| Error::from_reason("LZ4 stream failed"))?;
    let mut codec = guard
      .take()
      .ok_or_else(|| Error::from_reason("LZ4 stream closed"))?;
    if self.state.closed.load(Ordering::SeqCst) {
      return Err(Error::from_reason("LZ4 stream closed"));
    }
    if let Some(data) = &self.input {
      let mut input: &[u8] = data;
      let output = match &mut codec {
        Codec::Encode(enc) => enc.update(&mut input)?,
        Codec::Decode(dec) => dec.update(&mut input)?,
      };
      if !self.state.closed.load(Ordering::SeqCst) {
        *guard = Some(codec);
      }
      drop(guard);
      if self.state.closed.load(Ordering::SeqCst) {
        if let Ok(mut guard) = self.state.codec.try_lock() {
          guard.take();
        }
      }
      Ok(((data.len() - input.len()) as u32, output))
    } else {
      match codec {
        Codec::Encode(enc) => enc
          .writer
          .finish()
          .map(|buf| (0, buf))
          .map_err(|e| Error::from_reason(e.to_string())),
        Codec::Decode(dec) if dec.is_at_frame_boundary() => Ok((0, Vec::new())),
        Codec::Decode(_) => Err(Error::from_reason("Truncated LZ4 frame")),
      }
    }
  }

  fn resolve(&mut self, _env: Env, (consumed, output): Self::Output) -> Result<Self::JsValue> {
    Ok(StreamStep {
      consumed,
      output: output.into(),
    })
  }
}
