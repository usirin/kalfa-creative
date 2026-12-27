import { resolve } from 'node:path'
import { readWav } from './src/audio.mjs'
import { listener } from './src/session.mjs'
import { makeProbe } from './src/probe.mjs'

export default function ears(pi) {
  const listen = listener(pi)
  for (const name of ['listen', 'compare']) {
    const pair = name === 'compare'
    const usage = pair ? '/compare A.wav | B.wav | question' : '/listen file.wav | question'
    pi.registerCommand(name, {
      description: `Send up to 30s per WAV to OpenAI for listening: ${usage}`,
      async handler(args, ctx) {
        const parts = args.split('|').map(s => s.trim())
        const paths = parts.splice(0, pair ? 2 : 1)
        if (parts.length > 1 || paths.length !== (pair ? 2 : 1) || paths.some(s => !/\.wav$/i.test(s))) {
          return ctx.ui.notify(usage, 'warning')
        }
        const question = parts[0] || (pair ? 'What changed by ear? Give a timestamp and one tradeoff.'
          : 'What stands out by ear? Give one timestamp and a specific change to try.')
        if (!ctx.hasUI || !await ctx.ui.confirm('Send audio to OpenAI?', paths.join('\n'))) return
        await listen(ctx, signal => Promise.all(paths.map(p => readWav(resolve(ctx.cwd, p), signal))), question)
      },
    })
  }
  pi.registerCommand('earcheck', {
    description: 'Send synthetic beeps to OpenAI and check the count, without using the microphone',
    async handler(_, ctx) {
      const { count, wav } = makeProbe()
      const off = pi.on('agent_settled', () => {
        off()
        ctx.ui.notify(`The test clip contained ${count} beeps.`, 'info')
      })
      try { await listen(ctx, async () => [wav], 'Count the beeps. Reply with only the number.') }
      catch (e) { off(); throw e }
    },
  })
}
