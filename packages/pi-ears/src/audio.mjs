import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { spawn } from 'node:child_process'

const maxSeconds = 30
const maxBytes = 48 * 1024 * 1024

export async function readWav(path, signal) {
  if (!/\.wav$/i.test(path)) throw new Error('Select a local WAV file')
  const f = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await f.stat()
    if (!stat.isFile() || stat.size < 44 || stat.size > maxBytes) throw new Error('Expected a WAV up to 48 MiB')
    const buf = Buffer.alloc(stat.size)
    for (let offset = 0; offset < buf.length;) {
      signal?.throwIfAborted()
      const { bytesRead } = await f.read(buf, offset, buf.length - offset, offset)
      if (!bytesRead) throw new Error('Incomplete WAV')
      offset += bytesRead
    }
    if ((await f.stat()).ctimeMs !== stat.ctimeMs) throw new Error('WAV changed during read')
    return buf
  } finally { await f.close() }
}

// Feed only raw interleaved PCM to the decoder. No filenames, metadata, URLs or cover art.
export function pcm(wav) {
  const invalid = new Error('Expected a complete mono or stereo RIFF WAV (PCM 16/24/32 or float32)')
  if (!Buffer.isBuffer(wav) || wav.length < 44 || wav.length > maxBytes ||
      wav.toString('latin1', 0, 4) !== 'RIFF' || wav.toString('latin1', 8, 12) !== 'WAVE' ||
      wav.readUInt32LE(4) + 8 !== wav.length) throw invalid
  let fmt, data
  for (let i = 12; i < wav.length;) {
    if (i + 8 > wav.length) throw invalid
    const tag = wav.toString('latin1', i, i + 4)
    const n = wav.readUInt32LE(i + 4)
    const chunk = wav.subarray(i + 8, i + 8 + n)
    i += 8 + n + n % 2
    if (i > wav.length || (tag === 'fmt ' && fmt) || (tag === 'data' && data)) throw invalid
    if (tag === 'fmt ') fmt = chunk
    if (tag === 'data') data = chunk
  }
  if (!fmt || fmt.length < 16 || !data?.length) throw invalid
  let type = fmt.readUInt16LE(0)
  const channels = fmt.readUInt16LE(2), rate = fmt.readUInt32LE(4), bits = fmt.readUInt16LE(14)
  if (type === 65534) {
    if (fmt.length < 40 || fmt.toString('hex', 26, 40) !== '000000001000800000aa00389b71') throw invalid
    type = fmt.readUInt16LE(24)
  }
  const stride = channels * bits / 8
  if (![1, 2].includes(channels) || rate < 8000 || rate > 192000 ||
      !(type === 1 && [16, 24, 32].includes(bits) || type === 3 && bits === 32) ||
      fmt.readUInt16LE(12) !== stride || fmt.readUInt32LE(8) !== rate * stride || data.length % stride) throw invalid
  const seconds = data.length / stride / rate
  if (seconds > maxSeconds) throw new Error('Select an excerpt of 30 seconds or less')
  if (type === 3) for (let i = 0; i < data.length; i += 4) {
    if (!Number.isFinite(data.readFloatLE(i))) throw invalid
  }
  return { data, channels, rate, seconds, format: `${type === 3 ? 'f' : 's'}${bits}le` }
}

async function ffmpeg(input, args, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', ['-nostdin', '-hide_banner', '-nostats', '-xerror', '-protocol_whitelist', 'pipe',
      '-f', input.format, '-ar', String(input.rate), '-ac', String(input.channels), '-i', 'pipe:0',
      ...args, 'pipe:1'], { signal, timeout: 15000, killSignal: 'SIGKILL' })
    const chunks = []
    let log = ''
    child.stderr.on('data', chunk => { log = (log + chunk).slice(-8192) })
    child.stdout.on('data', chunk => chunks.push(chunk))
    child.on('error', reject)
    child.stdin.on('error', reject)
    child.on('close', code => code === 0 ? resolve({ log, data: Buffer.concat(chunks) })
      : reject(new Error('FFmpeg did not finish. Check the WAV and FFmpeg installation.')))
    child.stdin.end(input.data)
  })
}

export async function loudness(wav, signal) {
  return levels(pcm(wav), signal)
}

async function levels(input, signal) {
  const { log } = await ffmpeg(input, ['-af', 'ebur128=framelog=verbose:peak=true', '-f', 'null'], signal)
  const lufs = Number(/Integrated loudness:\s+I:\s+([-\d.]+) LUFS/.exec(log)?.[1])
  const peak = Number(/True peak:\s+Peak:\s+([-\d.]+) dBFS/.exec(log)?.[1])
  if (!Number.isFinite(lufs) || lufs <= -70 || !Number.isFinite(peak)) throw new Error('No measurable signal')
  return { lufs, peak }
}

// One static gain for each entire take. No compression or independent section normalization.
export async function prepare(wavs, signal, quality = 'mp3') {
  if (!['mp3', 'pcm'].includes(quality)) throw new Error('Unknown audio format')
  if (![1, 2].includes(wavs.length)) throw new Error('Choose one or two clips')
  const inputs = wavs.map(pcm)
  if (inputs.length === 2 && Math.abs(inputs[0].seconds - inputs[1].seconds) > 0.001) {
    throw new Error('Compare two excerpts of equal duration')
  }
  const readings = await Promise.all(inputs.map(input => levels(input, signal)))
  const target = Math.min(...readings.map(({ lufs, peak }) => lufs - Math.max(0, peak + 1.5)))
  const clips = []
  for (const [i, input] of inputs.entries()) {
    const gain = target - readings[i].lufs
    if (quality === 'pcm') {
      // No lossy codec. Preserve sample rate up to 48 kHz. Emit a minimal WAV
      // rather than FFmpeg's non-seekable header with an unknown data length.
      const rate = Math.min(input.rate, 48000)
      const { data } = await ffmpeg(input, ['-af', `volume=${gain}dB`, '-ar', String(rate), '-f', 's16le'], signal)
      const stride = input.channels * 2
      if (!data.length || data.length % stride || Math.abs(data.length / stride - input.seconds * rate) > 1.01) {
        throw new Error('Incomplete PCM conversion')
      }
      const header = Buffer.alloc(44)
      header.write('RIFF'); header.writeUInt32LE(36 + data.length, 4); header.write('WAVEfmt ', 8)
      header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(input.channels, 22)
      header.writeUInt32LE(rate, 24); header.writeUInt32LE(rate * stride, 28)
      header.writeUInt16LE(stride, 32); header.writeUInt16LE(16, 34)
      header.write('data', 36); header.writeUInt32LE(data.length, 40)
      const wav = Buffer.concat([header, data])
      const checked = await loudness(wav, signal)
      if (checked.peak > -0.5 || Math.abs(checked.lufs - target) > 0.2) {
        throw new Error('PCM headroom or loudness could not be verified')
      }
      clips.push({ mime: 'audio/wav', data: wav })
      continue
    }
    const { data } = await ffmpeg(input, ['-af', `volume=${gain}dB`, '-ar', '48000', '-codec:a', 'libmp3lame',
      '-b:a', '256k', '-write_xing', '0', '-id3v2_version', '0', '-f', 'mp3'], signal)
    if (!data.length || data.length > 1_000_000) throw new Error('Unexpected encoded length')
    clips.push({ mime: 'audio/mpeg', data })
  }
  return { clips, seconds: inputs[0].seconds, target, readings }
}
