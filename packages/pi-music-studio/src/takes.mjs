import { randomInt } from 'node:crypto'
import { capture, instances } from '../../ableton-mcp/src/taps.mjs'
import { loudness } from '../../pi-ears/src/audio.mjs'
import { measure, compareTakes } from './measure.mjs'
import { runPasses, withLive, unchanged } from '../../ableton-mcp/src/pass.mjs'
import { changeReport } from '../../ableton-mcp/src/inspection.mjs'
import { contrast } from './contrast.mjs'

// A short-lived desk, not a session attachment or disk recording. IDs never
// repeat in this process, even after a new session or explicit clear.
const lifetimeMs = 5 * 60_000
const capacity = 224 * 1024 * 1024
export class Takes {
  #takes = new Map()
  #sequence = 0
  #key
  #size = 0

  clear() {
    for (const id of this.#takes.keys()) this.#forget(id)
    this.#key = undefined
  }
  #forget(id) {
    const entry = this.#takes.get(id)
    if (!entry) return
    clearTimeout(entry.timer)
    this.#size -= entry.wav.length
    entry.wav.fill(0)
    this.#takes.delete(id)
  }
  add(batch, ttl = lifetimeMs) {
    const bytes = batch.reduce((sum, t) => sum + t.wav.length, 0)
    if (bytes + this.#size > capacity) throw new Error('Memory limit reached. Use /takes clear before recording again.')
    this.#size += bytes
    return batch.map(t => {
      const id = String(++this.#sequence)
      const timer = setTimeout(() => this.#forget(id), ttl)
      timer.unref()
      this.#takes.set(id, { ...t, timer })
      return id
    })
  }
  get(id) {
    const take = this.#takes.get(id)
    if (!take) throw new Error(`Take ${id} is missing or expired. See /takes.`)
    return take
  }
  list() { return [...this.#takes].map(([id, t]) => `#${id} · ${source(t)} · beats ${t.startBeat}–${t.startBeat + t.beats} · ${t.bpm} BPM · ${t.fingerprint.slice(0, 10)}`) }
  pick(ids, shuffle = false) {
    const takes = ids.map(id => this.get(id))
    if (new Set(ids).size !== ids.length) throw new Error('Select distinct takes')
    if (takes.some(t => t.snapshot?.main.id !== takes[0].snapshot?.main.id)) throw new Error('Different Live Sets')
    for (const field of ['source', 'pid', 'startBeat', 'beats', 'rate', 'bpm', 'frames']) {
      if (takes.some(t => t[field] !== takes[0][field])) throw new Error(`Different passages: ${field}`)
    }
    if (shuffle) {
      const order = randomInt(2) ? [1, 0] : [0, 1]
      this.#key = `A = #${ids[order[0]]}, B = #${ids[order[1]]}`
      return order.map(i => takes[i].wav)
    }
    return takes.map(t => t.wav)
  }
  reveal() { return this.#key ?? 'No blind comparison yet.' }
  compare(ids) {
    if (ids.length !== 4 || new Set(ids).size !== 4) throw new Error('Use three distinct repeats and a fourth candidate')
    if (new Set(ids.map(i => this.get(i).id)).size !== 1) throw new Error('Repeat on the same tap')
    const wavs = this.pick(ids)
    const first = this.get(ids[0])
    if (first.source !== 'process') return compareTakes(wavs.slice(0, 3), wavs[3])
    for (const id of ids.slice(1, 3)) unchanged(first.snapshot, this.get(id).snapshot)
    const mix = changeReport(first.snapshot, this.get(ids[3]).snapshot)
    return { ...contrast(wavs.slice(0, 3), wavs[3]), mix }
  }
}

function source(t) {
  return t.source === 'process' ? `Live output · estimated alignment (${t.timing.marginMs} ms polling margin + unknown device delay)` : `Tap ${t.id}`
}

function summary(id, t) {
  const { stats: m, levels: l } = t
  return [`#${id} · ${source(t)} · ${t.frames} frames at ${t.rate} Hz · ${t.bpm} BPM`,
    `${l.lufs} LUFS · ${l.peak} dBTP · mono loss ${m.monoLossDb.toFixed(1)} dB`,
    `Low / mid / high: ${Object.values(m.bandsDbfs).map(x => x.toFixed(1)).join(' / ')} dBFS`].join('\n')
}

export function registerTakes(pi, listen, record = capture, connect = withLive) {
  const desk = new Takes()
  let job, session
  function reset() {
    job?.abort()
    desk.clear()
  }
  for (const event of ['session_start', 'session_shutdown', 'session_tree', 'model_select']) pi.on(event, reset)
  function check(ctx) {
    const id = ctx.sessionManager.getSessionId()
    if (session !== id) { reset(); session = id }
    if (!ctx.hasUI || !ctx.isIdle()) throw new Error('Use the interactive studio while Pi is idle')
  }
  async function keep(batch, ctx, signal) {
    ctx.ui.setStatus('kalfa', 'Measuring locally…')
    for (const t of batch) {
      t.stats = measure(t.wav)
      t.levels = await loudness(t.wav, signal)
    }
    check(ctx)
    signal.throwIfAborted()
    const keys = desk.add(batch)
    return batch.map((t, i) => summary(keys[i], t)).join('\n') + '\nUse /hear to send a take. /takes clear discards all.'
  }
  pi.registerCommand('pass', {
    description: 'Play and keep a local 4/4 passage. /pass firstBar barCount [3] for one take or three baselines. No upload.',
    async handler(args, ctx) {
      check(ctx)
      if (job) throw new Error('Already armed. Use /takes clear to cancel.')
      const match = /^(\d{1,6})\s+(\d{1,2})(?:\s+(3))?$/.exec(args.trim())
      if (!match) throw new Error('Use /pass firstBar barCount [3]')
      const [, bar, count, repeats = 1] = match
      const controller = new AbortController()
      job = controller
      let batch
      try {
        batch = await connect(song => runPasses(song, { bar: +bar, count: +count, repeats: +repeats }, controller.signal, {
          async confirm(p) {
            const ok = await ctx.ui.confirm(`Play ${p.name} and capture Ableton output locally?`,
              `Bars ${p.bar}–${p.bar + p.count - 1} at ${p.bpm} BPM · ${p.repeats} × ${p.seconds}s including lead and tail.\n` +
              'Includes Live previews, not your microphone. No upload. Takes expire in 5 minutes.\n' +
              'Starts and stops playback, restores cursor unless interrupted. Stop in Live to cancel. No Arrangement recording.')
            check(ctx)
            return ok
          },
          status: text => ctx.ui.setStatus('kalfa', text),
        }))
        if (!batch.length) return
        const message = await keep(batch, ctx, controller.signal)
        batch = undefined
        ctx.ui.notify(message, 'info')
      } finally {
        batch?.forEach(t => t.wav.fill(0))
        job = undefined
        ctx.ui.setStatus('kalfa', undefined)
      }
    },
  })
  pi.registerCommand('take', {
    description: 'Arm local inserts for a 4/4 passage: /take firstBar barCount tapID [tapID…]. No upload.',
    async handler(args, ctx) {
      check(ctx)
      if (job) throw new Error('Already armed. Use /takes clear to cancel.')
      const [first, count, ...ids] = args.trim().split(/\s+/)
      if (![first, count].every(n => /^[1-9]\d{0,5}$/.test(n)) || !ids.length || ids.length > 4 ||
          !ids.every(n => /^[1-9]\d{5}$/.test(n)) || new Set(ids).size !== ids.length || +count > 64) {
        throw new Error('Use /take firstBar barCount tapID [tapID…] in 4/4')
      }
      const range = { startBeat: (+first - 1) * 4, beats: +count * 4 }
      const title = `Bars ${first}–${+first + +count - 1} in 4/4 · taps ${ids.join(', ')}`
      const controller = new AbortController()
      job = controller
      let batch
      try {
        if (!await ctx.ui.confirm('Arm a local take?', title + '\nKeep audio in memory for 5 minutes. No upload or transport changes.')) return
        controller.signal.throwIfAborted()
        check(ctx)
        controller.signal.throwIfAborted()
        batch = await record(ids, range, controller.signal, () => ctx.ui.setStatus('kalfa', `Armed · ${title} · press Play`))
        const message = await keep(batch, ctx, controller.signal)
        batch = undefined
        ctx.ui.notify(message, 'info')
      } finally {
        batch?.forEach(t => t.wav.fill(0))
        job = undefined
        ctx.ui.setStatus('kalfa', undefined)
      }
    },
  })
  pi.registerCommand('takes', {
    description: 'List local taps and temporary takes, or /takes clear, /takes reveal, /takes check 1 2 3 4',
    async handler(args, ctx) {
      check(ctx)
      const [action, ...ids] = args.trim().split(/\s+/)
      if (action === 'clear') { reset(); return ctx.ui.notify('Local takes cleared.', 'info') }
      if (action === 'reveal') return ctx.ui.notify(desk.reveal(), 'info')
      if (action === 'check') {
        const { change, difference, repeatability, mix, gainDb, listen: cue } = desk.compare(ids)
        if (mix) return ctx.ui.notify(`${change} · ${gainDb} dB overall · listen at ${cue.fromMs}–${cue.toMs} ms\n` +
          `${mix.total} observed field changes (excludes automation curves and rack internals)\n` +
          mix.changes.map(c => `${c.path}: ${c.before} → ${c.after}`).join('\n') + (mix.next ? '\nMore changes not shown.' : ''), 'info')
        return ctx.ui.notify(`${change} · ${difference.gainDb} dB gain · ${difference.residualRmsPct}% remaining after matching gain\n` +
          `Three-repeat tolerance ${repeatability.tolerance.residualRmsPct}% · largest difference at ${difference.worstAtMs ?? '—'} ms`, 'info')
      }
      if (action) throw new Error('Use /takes, /takes clear, /takes reveal or /takes check 1 2 3 4')
      const taps = await instances()
      ctx.ui.notify([`Tap IDs: ${taps.map(t => t.id).join(', ') || 'none. Insert Kalfa Tap in Ableton first.'}`,
        ...desk.list(), 'Use /take firstBar barCount tapID [tapID…] in 4/4.'].join('\n'), 'info')
    },
  })
  pi.registerCommand('hear', {
    description: 'Send a local take to Astra, or two in random order at equal loudness. /hear 1 [2] | question',
    async handler(args, ctx) {
      check(ctx)
      const [numbers, ...question] = args.split('|')
      const ids = numbers.trim().split(/\s+/)
      if (!ids.length || ids.length > 2 || !ids.every(i => /^\d+$/.test(i))) throw new Error('Use /hear 1 [2] | question')
      const sources = ids.map(id => `#${id} · ${source(desk.get(id))}`)
      if (!await ctx.ui.confirm('Send selected audio to OpenAI?', sources.join('\n') + '\nPCM WAV, up to 30 seconds each.')) return
      check(ctx)
      await listen(ctx, () => desk.pick(ids, ids.length === 2), question.join('|').trim() || (ids.length === 2
        ? 'Blind A/B. What changes in timbre, rhythm and space? Tie if unclear. Give a listening cue, not invented precision.'
        : 'Listen for masking, movement, depth and dynamics. Name a concrete moment and one adjustment to test.'))
    },
  })
}
