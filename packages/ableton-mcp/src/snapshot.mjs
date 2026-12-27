import { createHash } from 'node:crypto'

const MAX_READS = 16_384
const CONCURRENCY = 6
const READ_TIMEOUT_MS = 10_000

const limitations = [
  'Non-atomic reads. Live IDs (including the main track as set identity) are session-local, not persistent document IDs.',
  'Top-level devices and exposed controls only. No rack internals, plug-in state, modulation or automation curves; automated values are omitted.',
  'Arrangement clips overlapping the window only. MIDI digests cover note starts from zero or the earliest marker through the clip or loop end, not rendered playback.',
  'No Session clips, audio contents, warp edits, transport, tempo or meter. Numeric values are rounded to six decimal places.',
]

function requireEvidence(valid, field) {
  if (!valid) throw new Error(`Missing or invalid snapshot evidence: ${field}`)
}

function number(value, field) {
  requireEvidence(Number.isFinite(value), field)
  return Number(value.toFixed(6)) || 0
}

function flag(value, field) {
  requireEvidence([true, false, 0, 1].includes(value), field)
  return Boolean(value)
}

function digest(value) {
  return createHash('sha256').update(value).digest('hex')
}

function label(value, field) {
  requireEvidence(typeof value === 'string', field)
  // A user can paste a path into a name. Keep it comparable without exposing it.
  const pathLike = /[/\\]/.test(value) && !/^\d+\/\d+$/.test(value)
  return pathLike ? `redacted:${digest(value)}` : value
}

function id(raw, field) {
  const value = raw?.id
  requireEvidence(Number.isSafeInteger(value) || (typeof value === 'string' && value.trim()), `${field}.id`)
  return label(String(value), field)
}

function list(value, field, limit = MAX_READS) {
  requireEvidence(Array.isArray(value) && value.length <= limit, field)
  for (const item of value) requireEvidence(item != null, field)
  return value
}

// Namespace.get returns new wrappers. Only use raw fields from a freshly
// fetched, uncached parent collection; never retain or compare the wrappers.
async function indexed(items, field, capture) {
  const ids = items.map(item => id(item?.raw, field))
  requireEvidence(new Set(ids).size === ids.length, `${field} unique IDs`)
  return Object.fromEntries(await Promise.all(items.map(async (item, i) => [ids[i], await capture(item, i)])))
}

function noteDigest(notes) {
  const events = list(notes, 'notes', 100000).map(note => JSON.stringify([
    number(note?.start_time, 'note.start_time'), number(note.duration, 'note.duration'),
    number(note.pitch, 'note.pitch'), number(note.velocity, 'note.velocity'), flag(note.mute, 'note.mute'),
    number(note.probability, 'note.probability'), number(note.velocity_deviation, 'note.velocity_deviation'),
    number(note.release_velocity, 'note.release_velocity'),
  ]))
  // Ignore transient note IDs and enumeration order, but retain multiplicity.
  return digest(JSON.stringify(events.sort()))
}

/** Read a connected AbletonJS Song without changing selection, transport or Live state. */
export async function snapshot(song, { startBeat, beats }, signal) {
  const endBeat = startBeat + beats
  requireEvidence(Number.isFinite(startBeat) && startBeat >= 0 && Number.isFinite(beats) &&
    Number.isFinite(endBeat) && endBeat > startBeat, 'window')
  const controller = new AbortController()
  const stop = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
  const waiting = []
  let active = 0
  let calls = 0

  // One gate for all nested reads. AbletonJS has no RPC cancellation; stop
  // scheduling immediately on failure and discard any late replies.
  async function read(field, action) {
    stop.throwIfAborted()
    if (++calls > MAX_READS) throw new Error('Snapshot read limit exceeded')
    if (active === CONCURRENCY) await new Promise(resolve => waiting.push(resolve))
    else active++
    let timer, onAbort
    try {
      stop.throwIfAborted()
      const interrupted = new Promise((_, reject) => {
        onAbort = () => reject(stop.reason)
        stop.addEventListener('abort', onAbort, { once: true })
        timer = setTimeout(() => reject(new Error(`Snapshot read timed out: ${field}`)), READ_TIMEOUT_MS)
      })
      const value = await Promise.race([interrupted, action()])
      requireEvidence(value != null, field)
      return value
    } finally {
      clearTimeout(timer)
      if (onAbort) stop.removeEventListener('abort', onAbort)
      if (waiting.length) waiting.shift()()
      else active--
    }
  }
  function get(object, key) {
    requireEvidence(typeof object?.get === 'function', key)
    return read(key, () => object.get(key, false))
  }

  async function automation(parameter) {
    const state = await get(parameter, 'automation_state')
    requireEvidence([0, 1, 2].includes(state), 'automation_state')
    return state
  }

  async function control(parameter) {
    const automationState = await automation(parameter)
    const result = { name: label(parameter.raw?.name, 'parameter.name'), automationState }
    if (automationState === 0) result.value = number(parameter.raw.value, 'parameter.value')
    return result
  }

  async function device(item, order) {
    const { raw } = item
    const parameters = await Promise.all(list(await get(item, 'parameters'), 'parameters').map(control))
    const result = { order, name: label(raw.name, 'device.name'), className: label(raw.class_name, 'class_name'), parameters }
    // Live exposes the device activator as parameter zero. is_active is
    // another view of its live value and must not leak through automation.
    if (!parameters[0]?.automationState) result.active = flag(await get(item, 'is_active'), 'is_active')
    return result
  }

  async function clip(item) {
    const { raw } = item
    const midi = flag(raw.is_midi_clip, 'is_midi_clip')
    requireEvidence(midi !== flag(raw.is_audio_clip, 'is_audio_clip'), 'clip type')
    const result = {
      name: label(raw.name, 'clip.name'), midi, muted: flag(raw.muted, 'clip.muted'),
      start: number(raw.start_time, 'start_time'), end: number(raw.end_time, 'end_time'),
      looping: flag(await get(item, 'looping'), 'looping'),
      loopStart: number(await get(item, 'loop_start'), 'loop_start'),
      loopEnd: number(await get(item, 'loop_end'), 'loop_end'),
      startMarker: number(await get(item, 'start_marker'), 'start_marker'),
      endMarker: number(await get(item, 'end_marker'), 'end_marker'),
    }
    if (midi) {
      const from = Math.min(0, result.startMarker, result.loopStart)
      const span = Math.max(result.endMarker, result.loopEnd) - from
      requireEvidence(Number.isFinite(span) && span > 0, 'note span')
      requireEvidence(typeof item.getNotesExtended === 'function', 'getNotesExtended')
      result.noteDigest = noteDigest(await read('getNotesExtended', () => item.getNotesExtended(from, 0, span, 128)))
    }
    return result
  }

  async function track(item, order, kind, returnCount) {
    const { raw } = item
    const group = flag(raw.is_foldable, 'is_foldable')
    const grouped = flag(raw.is_grouped, 'is_grouped')
    const result = {
      order, name: label(raw.name, 'track.name'), group, solo: flag(raw.solo, 'solo'),
      groupId: grouped ? id(await get(item, 'group_track'), 'group_track') : null,
      arm: null,
      routing: {
        output: label(await get(item, 'current_output_routing'), 'current_output_routing'),
        outputChannel: label(await get(item, 'current_output_sub_routing'), 'current_output_sub_routing'),
      },
    }
    if (kind === 'track' && !group) {
      if (flag(await get(item, 'can_be_armed'), 'can_be_armed')) result.arm = flag(await get(item, 'arm'), 'arm')
      result.routing.input = label(await get(item, 'current_input_routing'), 'current_input_routing')
      result.routing.inputChannel = label(await get(item, 'current_input_sub_routing'), 'current_input_sub_routing')
      result.routing.monitor = number(await get(item, 'current_monitoring_state'), 'current_monitoring_state')
      const clips = list(await get(item, 'arrangement_clips'), 'arrangement_clips').filter(({ raw }) => {
        const start = number(raw?.start_time, 'start_time')
        const end = number(raw.end_time, 'end_time')
        requireEvidence(end > start, 'clip timing')
        return start < endBeat && end > startBeat
      })
      result.clips = await indexed(clips, 'clip', clip)
    }
    const mixer = await get(item, 'mixer_device')
    if (kind !== 'main') result.muteAutomationState = await automation(await get(mixer, 'track_activator'))
    if (!result.muteAutomationState) result.mute = flag(raw.mute, 'mute')
    const panMode = await get(mixer, 'panning_mode')
    requireEvidence([0, 1].includes(panMode), 'panning_mode')
    result.mixer = { volume: await control(await get(mixer, 'volume')), panMode }
    if (panMode === 0) result.mixer.pan = await control(await get(mixer, 'panning'))
    else {
      result.mixer.left = await control(await get(mixer, 'left_split_stereo'))
      result.mixer.right = await control(await get(mixer, 'right_split_stereo'))
    }
    if (kind !== 'main') {
      const sends = list(await get(mixer, 'sends'), 'sends')
      // A MIDI-only output has no audio sends. Require positive evidence
      // before accepting an empty send bank in a set with returns.
      if (sends.length !== returnCount) {
        requireEvidence(kind === 'track' && !sends.length &&
          !flag(await get(item, 'has_audio_output'), 'has_audio_output'), 'send count')
      }
      result.mixer.sends = await Promise.all(sends.map(control))
    }
    result.devices = await indexed(list(await get(item, 'devices'), 'devices'), 'device', device)
    return result
  }

  try {
    const tracks = list(await get(song, 'tracks'), 'tracks')
    const returns = list(await get(song, 'return_tracks'), 'return_tracks')
    const main = await get(song, 'master_track')
    const ids = [...tracks, ...returns, main].map(item => id(item?.raw, 'track'))
    requireEvidence(new Set(ids).size === ids.length, 'unique track IDs')
    const groups = new Set(tracks.filter(item => item.raw.is_foldable).map(item => id(item.raw, 'track')))
    const [capturedTracks, capturedReturns, capturedMain] = await Promise.all([
      indexed(tracks, 'track', (item, i) => track(item, i, 'track', returns.length)),
      indexed(returns, 'return', (item, i) => track(item, i, 'return', returns.length)),
      track(main, 0, 'main'),
    ])
    for (const item of [...Object.values(capturedTracks), ...Object.values(capturedReturns)]) {
      requireEvidence(item.groupId === null || groups.has(item.groupId), 'parent group')
    }
    stop.throwIfAborted()
    return {
      window: { startBeat, beats }, tracks: capturedTracks, returns: capturedReturns,
      main: { id: id(main.raw, 'main'), ...capturedMain }, limitations: [...limitations],
    }
  } finally {
    controller.abort()
  }
}

/** Compare JSON snapshots by ID, then field. Array indices identify sends and device parameters. */
export function differences(before, after) {
  const changes = []
  function visit(a, b, path) {
    if (a === b) return
    if (a && b && typeof a === 'object' && typeof b === 'object') {
      for (const key of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
        const segment = encodeURIComponent(key).replaceAll('.', '%2E')
        visit(Object.hasOwn(a, key) ? a[key] : undefined, Object.hasOwn(b, key) ? b[key] : undefined,
          path ? `${path}.${segment}` : segment)
      }
    } else changes.push({ path, before: a ?? null, after: b ?? null })
  }
  visit(before, after, '')
  return changes
}
