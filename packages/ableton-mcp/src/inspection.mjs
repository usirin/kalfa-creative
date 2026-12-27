import { randomUUID } from 'node:crypto'
import { differences, snapshot } from './snapshot.mjs'
import { transport, unchanged, withLive } from './pass.mjs'

// Clock and document changes invalidate comparisons, not just the affected rows.
export function changeReport(before, after, expected = [], offset = 0) {
  if (before.main.id !== after.main.id) throw new Error('Another Set or Live instance')
  unchanged(before.window, after.window)
  const changes = differences(before, after)
  const actual = new Set(changes.map(d => d.path)), allowed = new Set(expected)
  const unexpected = changes.filter(d => !allowed.has(d.path))
  const missing = expected.filter(p => !actual.has(p))
  const page = changes.slice(offset, offset + 12).map(({ path, before, after }) => {
    const short = v => typeof v === 'object' && v !== null ? '[structure]' : typeof v === 'string' ? v.slice(0, 90) : v
    return { path, before: short(before), after: short(after), expected: allowed.has(path) }
  })
  return { total: changes.length, unexpected: unexpected.length, missing, matches: !unexpected.length && !missing.length,
    changes: page, next: changes.length > offset + page.length ? offset + page.length : null }
}

export async function readMix({ bar, count }, signal) {
  return withLive(async song => {
    const state = await transport(song)
    if (state.is_playing || state.record_mode || state.session_record || state.back_to_arranger ||
        state.signature_numerator !== 4 || state.signature_denominator !== 4) throw new Error('Requires stopped 4/4 Arrangement playback, not recording')
    const window = { startBeat: (bar - 1) * 4, beats: count * 4, bpm: state.tempo }
    if (window.startBeat + window.beats > state.last_event_time) throw new Error('Window exceeds Arrangement')
    const mix = await snapshot(song, window, signal)
    unchanged(state, await transport(song))
    if (state.master_track !== mix.main.id) throw new Error('Set changed during inspection')
    return { ...mix, window }
  })
}

// IDs live only in this server, never in a model prompt or on disk unless the
// caller explicitly returns a handle. Reading a page does not reconnect to Live.
export class Inspections {
  #mixes = new Map()
  constructor(read = readMix) { this.read = read }
  async inspect(range, signal) {
    const mix = await this.read(range, signal)
    signal?.throwIfAborted()
    const id = randomUUID()
    if (this.#mixes.size >= 8) this.#mixes.delete(this.#mixes.keys().next().value)
    this.#mixes.set(id, mix)
    setTimeout(() => this.#mixes.delete(id), 300_000).unref()
    const tracks = Object.values(mix.tracks)
    return { id, ...mix.window, tracks: tracks.length, returns: Object.keys(mix.returns).length,
      solo: tracks.filter(t => t.solo).length, armed: tracks.filter(t => t.arm).length,
      limits: '5 min / 8 snapshots. Non-atomic; top-level controls and Arrangement clip metadata + MIDI, not audio, curves or plug-in internals.' }
  }
  get(id) {
    const mix = this.#mixes.get(id)
    if (!mix) throw new Error('Unknown or expired snapshot. Inspect again.')
    return mix
  }
  find({ id, contains = '', offset = 0 }) {
    const mix = this.get(id)
    const rows = []
    for (const [section, items] of [['tracks', mix.tracks], ['returns', mix.returns], ['main', { main: mix.main }]]) {
      for (const [key, t] of Object.entries(items)) {
        if (!t.name.toLowerCase().includes(contains.toLowerCase())) continue
        const path = section === 'main' ? 'main' : `${section}.${encodeURIComponent(key).replaceAll('.', '%2E')}`
        rows.push({ path, name: t.name.slice(0, 90), mute: t.mute ?? 'automated', solo: t.solo, arm: t.arm,
          output: t.routing.output.slice(0, 90), fader: t.mixer.volume.value ?? 'automated',
          clips: Object.keys(t.clips ?? {}).length, devices: Object.keys(t.devices).length })
      }
    }
    return { total: rows.length, rows: rows.slice(offset, offset + 12), next: offset + 12 < rows.length ? offset + 12 : null }
  }
  diff({ before, after, expected, offset }) {
    if (before === after) throw new Error('Compare two independent snapshots')
    return changeReport(this.get(before), this.get(after), expected, offset)
  }
}
