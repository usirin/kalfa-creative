import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { listener } from '../pi-ears/src/session.mjs'

const binary = fileURLToPath(new URL('../ableton-mcp/dist/kalfa-capture', import.meta.url))
export default function studio(pi) {
  const listen = listener(pi)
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
          const { stdout } = await promisify(execFile)(binary, [String(seconds)], {
            encoding: 'buffer', maxBuffer: 24 * 1024 * 1024, timeout: (seconds + 6) * 1000, signal,
          })
          return [stdout]
        } catch (e) {
          if (e.code === 'ENOENT') throw new Error('Build the macOS capture helper with npm run build:capture first')
          throw e
        } finally { ctx.ui.setStatus('kalfa', undefined) }
      }, question || 'Describe the groove, one moment that works, and one musical change to try next.')
    },
  })
}
