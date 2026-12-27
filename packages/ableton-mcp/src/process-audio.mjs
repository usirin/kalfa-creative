import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'
import { createHash } from 'node:crypto'

const binary = fileURLToPath(new URL('../dist/kalfa-capture', import.meta.url))
const maxBytes = 12 * 192000 * 4 + 44
const missing = 'Build the macOS capture helper with npm run build:capture first'

function validate(seconds) {
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 12) throw new Error('Use 1 to 12 seconds')
}

export async function liveOutput(seconds, signal) {
  validate(seconds)
  try {
    const { stdout } = await promisify(execFile)(binary, [String(seconds)], {
      encoding: 'buffer', maxBuffer: maxBytes, timeout: (seconds + 6) * 1000, signal,
    })
    return stdout
  } catch (e) {
    if (e.code === 'ENOENT') throw new Error(missing)
    throw e
  }
}

// The same Live-only helper as /jam, plus the CoreAudio host clock for cropping.
// No audio is returned until its process and device cleanup have both succeeded.
export function timedOutput(seconds, signal) {
  validate(seconds)
  signal.throwIfAborted()
  const child = spawn(binary, ['--timed', String(seconds)], {
    signal, stdio: ['ignore', 'pipe', 'pipe'], timeout: (seconds + 6) * 1000,
  })
  const pcm = Buffer.alloc(maxBytes)
  let bytes = 0, metadata, ready = false, error, status = ''
  const begin = Promise.withResolvers(), end = Promise.withResolvers()
  // A failed open can reject both promises before the caller is awaiting end.
  end.promise.catch(() => {})
  function fail(e) {
    error ??= e
    child.kill()
  }
  child.on('error', e => fail(e.code === 'ENOENT' ? new Error(missing) : e))
  child.stdout.on('data', data => {
    if (bytes + data.length > pcm.length) return fail(new Error('Oversize capture'))
    bytes += data.copy(pcm, bytes)
  })
  createInterface({ input: child.stderr }).on('line', line => {
    if (!ready && line === 'READY') {
      ready = true
      begin.resolve()
    } else if (ready && !metadata && line.startsWith('TIMING ')) {
      try { metadata = JSON.parse(line.slice(7)) } catch { fail(new Error('Invalid clock data')) }
    } else status = line.slice(0, 300)
  })
  child.once('close', code => {
    if (error || code !== 0 || !ready || !metadata || signal.aborted) {
      pcm.fill(0)
      const reason = error ?? new Error(status || 'No verified output from Ableton')
      begin.reject(reason); end.reject(reason)
    } else end.resolve({ metadata, wav: pcm.subarray(0, bytes), seconds })
  })
  return { ready: begin.promise, done: end.promise }
}

export function checkClock({ metadata: m, wav, seconds }) {
  validate(seconds)
  if (!m || !Number.isInteger(m.pid) || m.pid <= 0 || !Number.isInteger(m.rate) ||
      m.rate < 8000 || m.rate > 192000 || m.frames !== seconds * m.rate ||
      ![m.firstNs, m.endNs].every(v => typeof v === 'string' && /^\d{1,20}$/.test(v)) ||
      !Number.isSafeInteger(m.maxDriftNs) || m.maxDriftNs < 0 || m.maxDriftNs > 4e6 ||
      Math.abs(Number(BigInt(m.endNs) - BigInt(m.firstNs)) - seconds * 1e9) > 4e6) {
    throw new Error('Uncertain audio clock')
  }
  if (wav.length !== m.frames * 4 + 44 || wav.toString('latin1', 0, 4) !== 'RIFF' ||
      wav.readUInt32LE(4) !== wav.length - 8 || wav.toString('latin1', 8, 16) !== 'WAVEfmt ' ||
      wav.readUInt32LE(16) !== 16 || wav.readUInt16LE(20) !== 1 || wav.readUInt16LE(22) !== 2 ||
      wav.readUInt32LE(24) !== m.rate || wav.readUInt32LE(28) !== m.rate * 4 ||
      wav.readUInt16LE(32) !== 4 || wav.readUInt16LE(34) !== 16 ||
      wav.toString('latin1', 36, 40) !== 'data' || wav.readUInt32LE(40) !== m.frames * 4) {
    throw new Error('Incomplete or mismatched stereo capture')
  }
}

// Pair actual host sample time with bracketed Arrangement playhead observations.
// A constant output-device delay is not observable here. This is NOT the insert
// path; never report a sample-accurate timeline or use phase subtraction on it.
export function align(recording, polls, { startBeat, beats, bpm }) {
  checkClock(recording)
  const { metadata: m, wav } = recording
  const perBeat = 60e3 / bpm, durationMs = beats * perBeat
  if (![bpm, beats, startBeat, durationMs].every(Number.isFinite) || bpm < 20 || bpm > 999 ||
      startBeat < 0 || durationMs < 400 || durationMs > 11000 || polls.length < 4) throw new Error('Invalid passage')
  const origin = BigInt(m.firstNs)
  const offsets = []
  let previous, worstRead = 0
  for (const { before, after, beat } of polls) {
    const latency = Number(after - before) / 1e6
    const ms = Number((before + after) / 2n - origin) / 1e6
    if (!Number.isFinite(beat) || latency < 0 || latency > 80) throw new Error('Uncertain playhead reading')
    if (previous && (ms <= previous.ms || ms - previous.ms > 250 || beat < previous.beat ||
        Math.abs((beat - previous.beat) * perBeat - (ms - previous.ms)) > 80)) {
      throw new Error('Seek, loop or stalled playhead')
    }
    previous = { ms, beat }
    worstRead = Math.max(worstRead, latency)
    offsets.push(ms + (startBeat - beat) * perBeat)
  }
  if (polls[0].beat >= startBeat || previous.beat <= startBeat + beats) throw new Error('Incomplete passage observations')
  offsets.sort((a, b) => a - b)
  const offset = offsets[Math.floor(offsets.length / 2)]
  const spread = Math.max(offset - offsets[0], offsets.at(-1) - offset)
  const marginMs = Math.ceil(spread + worstRead / 2 + m.maxDriftNs / 1e6 + 1)
  if (marginMs > 75 || offset < marginMs || offset + durationMs + marginMs > recording.seconds * 1000) {
    throw new Error('Insufficient timing confidence or incomplete capture; no padding applied')
  }
  const first = Math.round(offset * m.rate / 1000), frames = Math.round(durationMs * m.rate / 1000)
  const result = Buffer.alloc(44 + frames * 4)
  wav.copy(result, 0, 0, 44)
  result.writeUInt32LE(result.length - 8, 4); result.writeUInt32LE(frames * 4, 40)
  wav.copy(result, 44, 44 + first * 4, 44 + (first + frames) * 4)
  return { id: 'Live output', pid: m.pid, source: 'process', wav: result, startBeat, beats, bpm, frames, rate: m.rate,
    timing: { alignment: 'estimated', marginMs, deviceLatency: 'unknown', polls: polls.length },
    fingerprint: createHash('sha256').update(result).digest('hex') }
}
