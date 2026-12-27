import { lstat, readdir } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { createHash } from 'node:crypto'

const headerBytes = 48
const stride = 8 // interleaved stereo float32
const maxBlock = 32768
const maxBytes = 96 * 1024 * 1024

// Only instance IDs from the local insert directory, never arbitrary socket paths.
export async function instances() {
  if (process.platform !== 'darwin') return []
  const uid = process.getuid()
  const dir = `/tmp/kalfa-${uid}`
  const stat = await lstat(dir).catch(e => {
    if (e.code !== 'ENOENT') throw e
  })
  if (!stat) return []
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o777) !== 0o700) throw new Error('Unsafe tap directory')
  const found = []
  for (const name of await readdir(dir)) {
    const m = /^tap-([1-9]\d*)-([1-9]\d{5})\.sock$/.exec(name)
    if (!m) continue
    const path = `${dir}/${name}`
    const info = await lstat(path).catch(e => {
      if (e.code !== 'ENOENT') throw e
    })
    if (!info?.isSocket() || info.uid !== uid) continue
    try { process.kill(Number(m[1]), 0) } catch { continue }
    found.push({ id: m[2], pid: Number(m[1]), path })
  }
  return found.sort((a, b) => a.id.localeCompare(b.id))
}

export async function* blocks(socket) {
  let pending = Buffer.alloc(0), seq = 0
  for await (const chunk of socket) {
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk
    while (pending.length >= headerBytes) {
      const count = pending.readUInt32LE(8), flags = pending.readUInt32LE(12)
      if (pending.toString('latin1', 0, 4) !== 'KTP1' || !count || count > maxBlock || flags > 3) {
        throw new Error('Invalid audio packet')
      }
      const bytes = headerBytes + count * stride
      if (pending.length < bytes) break
      if (pending.readUInt32LE(4) !== seq++) throw new Error('Lost audio block')
      const current = pending
      pending = pending.subarray(bytes)
      yield { count, playing: !!(flags & 1), valid: !!(flags & 2),
        rate: current.readDoubleLE(16), beat: current.readDoubleLE(24),
        bpm: current.readDoubleLE(32), sample: current.readDoubleLE(40),
        data: current.subarray(headerBytes, bytes) }
    }
  }
  throw new Error('Tap closed before the complete passage arrived')
}

function stereo(rate, frames) {
  const wav = Buffer.alloc(44 + frames * stride)
  wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(3, 20); wav.writeUInt16LE(2, 22)
  wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * stride, 28)
  wav.writeUInt16LE(stride, 32); wav.writeUInt16LE(32, 34)
  wav.write('data', 36); wav.writeUInt32LE(frames * stride, 40)
  return wav
}

function range({ startBeat, beats }) {
  if (!Number.isFinite(startBeat) || startBeat < 0 || startBeat > 1576800 ||
      !Number.isFinite(beats) || beats <= 0 || beats > 256) throw new Error('Invalid beat range')
}

// Host beat is the musical coordinate, not a wall clock. Round the two boundaries
// on one sample grid. Check every intermediate block against BOTH clocks.
export async function extract(stream, request, byteLimit = maxBytes) {
  range(request)
  const { startBeat, beats } = request
  let origin, framesPerBeat, first, last, seen = 0, copied = 0, wav, nonzero = false
  try {
    for await (const packet of stream) {
      const { playing, valid, rate, beat, bpm, sample, count, data } = packet
      if (!playing && !origin) continue
      if (!playing) throw new Error('Playback stopped during the take')
      if (!valid || !Number.isInteger(rate) || rate < 8000 || rate > 192000 ||
          !Number.isFinite(bpm) || bpm < 20 || bpm > 999 || !Number.isFinite(beat) ||
          Math.abs(beat) > 2e6 || !Number.isSafeInteger(sample)) throw new Error('Host timing unavailable')
      if (!origin) {
        origin = { rate, beat, bpm, sample }
        framesPerBeat = 60 * rate / bpm
        first = Math.round((startBeat - beat) * framesPerBeat)
        last = Math.round((startBeat + beats - beat) * framesPerBeat)
        if (first < 0) throw new Error('Missed the start. Arm before the passage, then play from earlier.')
        if (last - first < .4 * rate || last - first > 30 * rate || (last - first) * stride > byteLimit) {
          throw new Error('Choose a shorter passage or fewer taps (0.4–30 s, 96 MiB total)')
        }
        wav = stereo(rate, last - first)
      }
      if (rate !== origin.rate || bpm !== origin.bpm) throw new Error('Rate or tempo changed')
      if (sample - origin.sample !== seen || Math.abs((beat - origin.beat) * framesPerBeat - seen) > .51) {
        throw new Error('Seek, loop or discontinuous host clock')
      }
      const lo = Math.max(0, first - seen), hi = Math.min(count, last - seen)
      if (hi > lo) {
        for (let i = lo * stride; i < hi * stride; i += 4) {
          const value = data.readFloatLE(i)
          if (!Number.isFinite(value)) throw new Error('Invalid audio sample')
          if (Math.abs(value) > 1e-7) nonzero = true
        }
        data.copy(wav, 44 + copied * stride, lo * stride, hi * stride)
        copied += hi - lo
      }
      seen += count
      if (seen >= last) {
        if (copied !== last - first || !nonzero) throw new Error('Silent or incomplete take')
        return { wav, startBeat, beats, rate, bpm, frames: copied, sample: origin.sample + first,
          fingerprint: createHash('sha256').update(wav).digest('hex') }
      }
    }
    throw new Error('Incomplete take')
  } catch (e) {
    wav?.fill(0)
    throw e
  }
}

export function validateGroup(takes) {
  if (!takes.length) throw new Error('Select at least one tap')
  for (const field of ['pid', 'startBeat', 'beats', 'rate', 'bpm', 'sample', 'frames']) {
    if (takes.some(t => t[field] !== takes[0][field])) throw new Error(`Tap mismatch: ${field}`)
  }
  return takes
}

export async function capture(ids, request, signal, onArmed) {
  range(request)
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > 4 || new Set(ids).size !== ids.length) {
    throw new Error('Choose one to four distinct tap IDs')
  }
  const all = await instances()
  const taps = ids.map(id => {
    const matches = all.filter(t => t.id === id)
    if (matches.length !== 1) throw new Error(`Missing or ambiguous tap ID: ${id}`)
    return matches[0]
  })
  if (taps.some(t => t.pid !== taps[0].pid)) throw new Error('Choose taps in the same host')
  const timeout = AbortSignal.timeout(90000)
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
  combined.throwIfAborted()
  const sockets = [], results = []
  const abort = () => sockets.forEach(s => s.destroy())
  combined.addEventListener('abort', abort, { once: true })
  try {
    const ready = taps.map(({ path }) => new Promise((resolve, reject) => {
      const socket = createConnection(path, resolve)
      sockets.push(socket)
      socket.on('error', reject)
      socket.once('close', () => reject(new Error('Tap disconnected')))
    }))
    await Promise.all(ready)
    combined.throwIfAborted()
    const jobs = sockets.map(async (socket, i) => {
      const result = await extract(blocks(socket), request, maxBytes / sockets.length)
      const { pid, id } = taps[i]
      results[i] = { pid, id, ...result }
    })
    const done = Promise.all(jobs)
    for (const socket of sockets) socket.write('ARM\n')
    onArmed?.()
    await done
    combined.throwIfAborted()
    return validateGroup(results)
  } catch (e) {
    abort()
    for (const result of results) result?.wav.fill(0)
    combined.throwIfAborted()
    throw e
  } finally {
    combined.removeEventListener('abort', abort)
    abort()
  }
}
