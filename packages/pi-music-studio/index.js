import { liveOutput } from '../ableton-mcp/src/process-audio.mjs'
import { listener } from '../pi-ears/src/session.mjs'
import { registerTakes } from './src/takes.mjs'

export default function studio(pi) {
  const listen = listener(pi)
  registerTakes(pi, listen)
  pi.registerCommand('jam', {
    description: 'Send 1–12 seconds of Ableton playback to OpenAI: /jam 8 | What fights the kick?',
    async handler(args, ctx) {
      const [duration, question] = args.split('|').map(s => s.trim())
      const seconds = Number(duration || '8')
      if (!Number.isInteger(seconds) || seconds < 1 || seconds > 12) throw new Error('Use /jam 1 through /jam 12')
      if (!ctx.hasUI || !await ctx.ui.confirm(`Send ${seconds}s of Ableton audio to OpenAI?`,
        'Captures Live output including previews, not your microphone. Start playback before confirming.')) return
      await listen(ctx, async signal => {
        ctx.ui.setStatus('kalfa', `Listening to Live · ${seconds}s`)
        try {
          return [await liveOutput(seconds, signal)]
        } finally { ctx.ui.setStatus('kalfa', undefined) }
      }, question || 'Describe the groove, one moment that works, and one musical change to try next.')
    },
  })
}
