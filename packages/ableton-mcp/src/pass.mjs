import { setTimeout as delay } from 'node:timers/promises'
import { timedOutput, align } from './process-audio.mjs'
import { snapshot, differences } from './snapshot.mjs'

import { access } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { join, relative } from 'node:path'
import { tmpdir } from 'node:os'
import { createServer } from 'node:net'
import { once } from 'node:events'

// MCP clients can strip TMPDIR. AbletonJS waits indefinitely if its port file
// is missing, even when start(timeout) is used. Refuse before opening a client.
async function bridgeDirectory() {
  const dir = process.platform === 'darwin' && !process.env.TMPDIR
    ? execFileSync('/usr/bin/getconf', ['DARWIN_USER_TEMP_DIR'], { encoding: 'utf8', timeout: 1500 }).trim()
    : tmpdir()
  try { await access(join(dir, 'ableton-js-server.port')) }
  catch { throw new Error('Start Ableton Live and enable its AbletonJS Remote Script first') }
  return dir
}

let connected = false
// Lazy load so /jam and the offline ear commands still work without AbletonJS.
export async function withLive(fn) {
  if (connected) throw new Error('Another Live operation is active')
  connected = true
  try {
    const { Ableton } = await import('ableton-js')
    const dir = await bridgeDirectory()
    const portFile = role => relative(tmpdir(), join(dir, `ableton-js-${role}.port`))
    const client = new Ableton({ disableCache: true, logger: { info() {}, warn() {}, error() {}, debug() {} },
      serverPortFile: portFile('server'), clientPortFile: portFile('client') })
    // Different Pi and MCP processes must not steal one another's reply port.
    const lock = createServer(socket => socket.destroy())
    lock.listen(join(dir, 'kalfa-live.sock'))
    try { await once(lock, 'listening') }
    catch { throw new Error('Live is busy or the studio lock is unavailable') }
    try {
      await client.start(2600)
      return await fn(client.song)
    } finally {
      try { await client.close() } finally { lock.close() }
    }
  } finally { connected = false }
}

const keys = ['tempo', 'signature_numerator', 'signature_denominator', 'loop', 'loop_start', 'loop_length',
  'last_event_time', 'metronome', 'punch_in', 'punch_out', 'arrangement_overdub', 'back_to_arranger',
  'is_playing', 'session_record', 'record_mode', 'start_time', 'current_song_time', 'master_track']
const tick = 1 / 960
const close = (x, y) => Math.abs(x - y) <= tick

export async function transport(song) {
  const values = await Promise.all(keys.map(k => song.get(k, false)))
  const result = Object.fromEntries(keys.map((k, i) => [k, values[i]]))
  result.master_track = result.master_track.raw.id
  if (!result.master_track || keys.some(k => result[k] == null) ||
      !['current_song_time', 'start_time', 'loop_start', 'loop_length', 'tempo', 'last_event_time']
        .every(k => Number.isFinite(result[k]))) throw new Error('Incomplete transport state')
  return result
}

export function planPass(state, bar, count) {
  for (const k of ['is_playing', 'session_record', 'record_mode', 'metronome', 'back_to_arranger',
    'punch_in', 'punch_out', 'arrangement_overdub']) {
    if (state[k] !== false) throw new Error(`Not safe to audition: ${k}`)
  }
  if (state.signature_numerator !== 4 || state.signature_denominator !== 4) throw new Error('Use a fixed 4/4 passage')
  if (![bar, count].every(n => Number.isSafeInteger(n) && n > 0)) throw new Error('Use positive whole bars')
  const startBeat = (bar - 1) * 4, beats = count * 4, bpm = state.tempo
  if (!Number.isFinite(bpm) || bpm < 20 || bpm > 999) throw new Error('Unknown tempo')
  const lead = Math.ceil(bpm / 60 * .8), cue = startBeat - lead
  const seconds = Math.ceil((beats + lead) * 60 / bpm + .8)
  if (seconds > 12) throw new Error('Shorten the selection. 12 seconds maximum including lead and tail.')
  const limit = state.loop ? state.loop_start + state.loop_length : state.last_event_time
  if (cue < (state.loop ? state.loop_start : 0) || cue + (seconds + 1.2) * bpm / 60 > limit) {
    throw new Error('Leave a little playback room before and after the passage, inside the current loop')
  }
  return { bar, count, startBeat, beats, bpm, cue, seconds }
}

export function unchanged(expected, actual) {
  const changes = differences(expected, actual)
  if (changes.length) throw new Error(`Live changed: ${changes.slice(0, 3).map(c => c.path).join(', ')}. Take discarded.`)
}

const clock = () => process.hrtime.bigint()
const sleep = (ms, signal) => delay(ms, undefined, { signal })

// Strict ownership: stop only a run we actually started. A human stop, seek,
// recording, or switched document ends ownership. Never restart on failure.
export async function playPass(song, initial, plan, signal, {
  open = timedOutput, now = clock, wait = sleep, read = transport,
} = {}) {
  const controller = new AbortController()
  const stop = AbortSignal.any([signal, controller.signal])
  let pending, packet, requested = false, owned = false, began, cueConfirmed = false
  let failed
  const samples = []
  const cued = { ...initial, start_time: plan.cue, current_song_time: plan.cue }
  const samePass = state => state.master_track === initial.master_track && state.is_playing === true &&
    !state.record_mode && !state.session_record && !state.back_to_arranger && close(state.start_time, plan.cue) &&
    Math.abs((state.current_song_time - plan.cue) * 60 / plan.bpm - Number(now() - began) / 1e9) < .45
  async function restore() {
    if (!cueConfirmed) return
    if (owned) {
      const state = await read(song)
      if (!samePass(state)) throw new Error('Transport control changed. No stop or rewind sent.')
      if (!await song.safeStopPlaying()) throw new Error('Playback stopped elsewhere. Cursor left alone.')
      await wait(75)
      const stopped = await read(song)
      if (Math.abs(stopped.current_song_time - state.current_song_time) * 60 / plan.bpm > .25) {
        throw new Error('Cursor moved while stopping. No rewind sent.')
      }
      unchanged({ ...cued, current_song_time: stopped.current_song_time }, stopped)
    } else if (requested) {
      throw new Error('Playback ownership not confirmed. No stop or rewind sent. Check Live before retrying.')
    } else unchanged(cued, await read(song))
    await song.set('current_song_time', initial.current_song_time)
    await song.set('start_time', initial.start_time)
    await wait(70)
    const restored = await read(song)
    for (const k of ['start_time', 'current_song_time']) if (close(initial[k], restored[k])) restored[k] = initial[k]
    unchanged(initial, restored)
  }
  try {
    unchanged(initial, await read(song))
    stop.throwIfAborted()
    await song.set('current_song_time', plan.cue)
    await song.set('start_time', plan.cue)
    await wait(70)
    unchanged(cued, await read(song))
    cueConfirmed = true
    stop.throwIfAborted()
    pending = open(plan.seconds, stop)
    let complete = false, captureError
    pending.done.then(rec => { packet = rec; complete = true }, e => { captureError = e; complete = true })
    await pending.ready
    unchanged(cued, await read(song))
    stop.throwIfAborted()
    if (complete) throw captureError ?? new Error('Capture ended before playback')
    began = now()
    requested = true
    owned = await song.safeStartPlaying()
    if (!owned) throw new Error('Live was already playing')
    do {
      await wait(65, stop)
      const before = now(), state = await read(song), after = now()
      const last = samples.at(-1)
      const elapsed = last && Number(before + after - last.before - last.after) / 2e9
      const progress = last && (state.current_song_time - last.beat) * 60 / plan.bpm
      if (!samePass(state) || (last && (progress < 0 || Math.abs(progress - elapsed) > .08))) {
        owned = false
        throw new Error('Playback interrupted')
      }
      unchanged({ ...cued, is_playing: true, current_song_time: state.current_song_time }, state)
      samples.push({ before, after, beat: state.current_song_time })
      if (after - began > BigInt(plan.seconds + 1) * 1000000000n) throw new Error('Capture overran')
    } while (!complete)
    if (captureError) throw captureError
    stop.throwIfAborted()
  } catch (e) { failed = e }
  finally {
    controller.abort()
    try { await restore() } catch (e) { failed = e }
    if (pending) await pending.done.catch(() => {})
  }
  try {
    if (failed) throw failed
    signal.throwIfAborted()
    return align(packet, samples, plan)
  } finally { packet?.wav.fill(0) }
}

async function readCursor(song, initial, read) {
  const state = await read(song), normalized = { ...state }
  for (const k of ['start_time', 'current_song_time']) if (close(initial[k], state[k])) normalized[k] = initial[k]
  unchanged(initial, normalized)
  return state
}

// The UI supplies permission; nothing calls playPass on a refused preview.
export async function runPasses(song, { bar, count, repeats }, signal, { confirm, status }, {
  read = transport, inspect = snapshot, play = playPass,
} = {}) {
  if (![1, 3].includes(repeats)) throw new Error('Choose one take or three independent repeats')
  const initial = await read(song)
  const plan = planPass(initial, bar, count)
  signal.throwIfAborted()
  const name = await song.get('name', false)
  if (!await confirm({ ...plan, name: name || 'Untitled', repeats })) return []
  signal.throwIfAborted()
  unchanged(initial, await read(song))
  status('Checking the mix…')
  const before = await inspect(song, plan, signal)
  if (before.main.id !== initial.master_track) throw new Error('Live Set changed during inspection')
  const batch = []
  try {
    for (let i = 0; i < repeats; i++) {
      signal.throwIfAborted()
      status(`Local playback ${i + 1}/${repeats} · bars ${bar}–${bar + count - 1}`)
      const current = await readCursor(song, initial, read)
      const take = await play(song, current, plan, signal)
      batch.push({ ...take, snapshot: before })
      if (take.pid !== batch[0].pid || take.rate !== batch[0].rate) throw new Error('Live process or audio device changed')
      status('Checking the Set and cursor…')
      unchanged(before, await inspect(song, plan, signal))
      await readCursor(song, initial, read)
    }
    signal.throwIfAborted()
    return batch
  } catch (e) {
    for (const t of batch) t.wav.fill(0)
    throw e
  }
}
