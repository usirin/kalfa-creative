import { pcm } from '../../pi-ears/src/audio.mjs'

function decode(wav) {
  const { data, channels, rate, seconds, format } = pcm(wav)
  const read = {
    s16le: i => data.readInt16LE(i * 2) / 32768,
    s24le: i => data.readIntLE(i * 3, 3) / 8388608,
    s32le: i => data.readInt32LE(i * 4) / 2147483648,
    f32le: i => data.readFloatLE(i * 4),
  }[format]
  const frames = Math.round(seconds * rate) // pcm validates whole frames before computing seconds.
  return { rate, channels, frames, seconds, read }
}

const round = x => Number(x.toFixed(4)) + 0 // Normalize signed zero for JSON round-trips.
// Sample levels, not true peak or perceptual loudness. Use a finite -160 dB display floor.
const db = amplitude => round(20 * Math.log10(Math.max(1e-8, amplitude)))

// Second-order Butterworth filters, zero state at the start of each channel.
// Broad, overlapping indicators; neither brick-wall bins nor additive powers.
function filter(rate, hz, highPass) {
  const w = 2 * Math.PI * hz / rate
  const alpha = Math.sin(w) / Math.SQRT2
  const scale = 1 / (1 + alpha)
  const sign = highPass ? -1 : 1
  const b = (1 - sign * Math.cos(w)) * scale / 2
  const a1 = -2 * Math.cos(w) * scale, a2 = (1 - alpha) * scale
  let z1 = 0, z2 = 0
  return x => {
    const y = b * x + z1
    z1 = 2 * sign * b * x - a1 * y + z2
    z2 = b * x - a2 * y
    return y
  }
}

function analyze(input) {
  const { rate, channels, frames, seconds, read } = input
  const count = frames * channels
  const window = Math.min(frames, Math.round(rate * 0.02))
  const powers = new Float64Array(Math.ceil(frames / window))
  let sum = 0, peak = 0, peakFrame = 0, low = 0, mid = 0, high = 0
  let left = 0, right = 0, cross = 0, mono = 0
  for (let c = 0; c < channels; c++) {
    const lp = filter(rate, 150, false), hp = filter(rate, 2500, true)
    const midIn = filter(rate, 150, true), midOut = filter(rate, 2500, false)
    for (let frame = 0, i = c; frame < frames; frame++, i += channels) {
      const x = read(i)
      if (Math.abs(x) > peak) { peak = Math.abs(x); peakFrame = frame }
      sum += x * x
      powers[Math.floor(frame / window)] += x * x
      low += lp(x) ** 2
      mid += midOut(midIn(x)) ** 2
      high += hp(x) ** 2
      if (c === 0) left += x * x
      else {
        const l = read(i - 1)
        right += x * x
        cross += l * x
        mono += ((l + x) / 2) ** 2
      }
    }
  }
  const rms = Math.sqrt(sum / count)
  const monoRms = channels === 1 ? rms : Math.sqrt(mono / frames)
  // Only complete windows (or the entire excerpt if shorter than 20 ms).
  const windows = powers.subarray(0, Math.floor(frames / window)).sort()
  const percentile = p => db(Math.sqrt(windows[Math.round((windows.length - 1) * p)] / (window * channels)))
  const report = {
    rate, channels, frames, seconds, signal: rms > 10 ** (-90 / 20),
    rmsDbfs: db(rms), peakDbfs: db(peak), crestDb: rms ? db(peak / rms) : null,
    bandsDbfs: {
      below150Hz: db(Math.sqrt(low / count)), from150To2500Hz: db(Math.sqrt(mid / count)),
      above2500Hz: db(Math.sqrt(high / count)),
    },
    // Zero-lag, uncentered L/R correlation. Mono loss compares (L+R)/2 to stereo RMS.
    stereoCorrelation: left && right ? round(cross / Math.sqrt(left * right)) : null,
    monoRmsDbfs: db(monoRms), monoLossDb: rms ? Math.max(0, -db(monoRms / rms)) : null,
    dynamics: {
      windowMs: round(1000 * window / rate), p10Dbfs: percentile(0.1), p50Dbfs: percentile(0.5),
      p90Dbfs: percentile(0.9), maxDbfs: percentile(1), peakAtMs: peak ? round(1000 * peakFrame / rate) : null,
    },
  }
  return { ...input, rms, peak, report }
}

export function measure(wav) {
  return analyze(decode(wav)).report
}

// Match one positive RMS gain across both channels. Do not align, invert, or
// stretch: a timing/polarity change should survive even at identical levels.
// worstAtMs locates the largest residual, not the amount or cause of a delay.
function difference(reference, take) {
  const gain = take.rms / reference.rms
  const count = reference.frames * reference.channels
  let sum = 0, peak = 0, index = 0
  for (let i = 0; i < count; i++) {
    const delta = Math.abs(take.read(i) / gain - reference.read(i))
    sum += delta * delta
    if (delta > peak) { peak = delta; index = i }
  }
  return {
    gainDb: round(20 * Math.log10(gain)),
    residualRmsPct: round(100 * Math.sqrt(sum / count) / reference.rms),
    residualPeakPct: round(100 * peak / reference.peak),
    worstAtMs: peak ? round(1000 * Math.floor(index / reference.channels) / reference.rate) : null,
  }
}

// Capture heuristics, not confidence intervals or audibility thresholds. Allow
// small quantization/noise differences and 1.5x observed scatter, but never let
// erratic renders (e.g. free-running oscillators) set unbounded tolerances.
const floors = { gainDb: 0.1, residualRmsPct: 0.3, residualPeakPct: 1 }
const limits = { gainDb: 1, residualRmsPct: 10, residualPeakPct: 25 }

// All differences (including the worst absolute baseline scatter) use the
// first render as reference. Changes below tolerance may go undetected.
export function compareTakes(baseline, candidate) {
  // Distinct buffers can legitimately contain identical PCM. Only the caller
  // can establish that they came from independent captures of the same window.
  if (!Array.isArray(baseline) || baseline.length < 3 || new Set(baseline).size !== baseline.length) {
    throw new Error('Expected at least three independent baseline WAVs')
  }
  const reference = analyze(decode(baseline[0]))
  if (!reference.report.signal) throw new Error('No measurable signal in baseline (RMS must exceed -90 dBFS)')
  function checked(wav) {
    const input = decode(wav)
    if (input.rate !== reference.rate || input.channels !== reference.channels || input.frames !== reference.frames) {
      throw new Error('Takes must match sample rate, channels and exact frame count')
    }
    const take = analyze(input)
    if (!take.report.signal) throw new Error('No measurable signal (RMS must exceed -90 dBFS)')
    return take
  }

  const worst = { gainDb: 0, residualRmsPct: 0, residualPeakPct: 0 }
  const tolerance = { ...floors }
  for (let i = 1; i < baseline.length; i++) {
    const delta = difference(reference, checked(baseline[i]))
    for (const key of Object.keys(worst)) {
      worst[key] = Math.max(worst[key], Math.abs(delta[key]))
      if (worst[key] > limits[key]) throw new Error(`Inconsistent baseline: ${key} exceeds ${limits[key]}`)
      tolerance[key] = Math.min(limits[key], Math.max(floors[key], round(1.5 * worst[key])))
    }
  }
  const take = checked(candidate)
  const delta = difference(reference, take)
  const changed = delta.residualRmsPct > tolerance.residualRmsPct || delta.residualPeakPct > tolerance.residualPeakPct
  return {
    change: changed ? 'signal-change' : Math.abs(delta.gainDb) > tolerance.gainDb ? 'gain-only' : 'within-repeatability',
    baseline: reference.report, candidate: take.report,
    repeatability: { takes: baseline.length, worst, tolerance }, difference: delta,
  }
}
