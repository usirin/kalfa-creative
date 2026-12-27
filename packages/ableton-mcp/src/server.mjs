import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { Inspections } from './inspection.mjs'

const desk = new Inspections()
const server = new McpServer({ name: 'kalfa-live', version: '0.0.1' }, {
  instructions: 'Read-only Ableton inspections. Call inspect_mix once per state, then query or compare the handles locally. Use one Live client at a time. Never starts playback or accesses audio.',
})
const offset = z.number().int().min(0).max(1_000_000).optional()
function tool(name, description, inputSchema, fn) {
  server.registerTool(name, { description, inputSchema, annotations: { readOnlyHint: true, destructiveHint: false } }, async (args, { signal }) => {
    const result = await fn(args, signal)
    return { structuredContent: result, content: [{ type: 'text', text: JSON.stringify(result) }] }
  })
}
tool('inspect_mix', 'Snapshot stopped 4/4 Live Set controls and clips for one-based bars. Returns a temporary handle, not the raw Set.', {
  bar: z.number().int().positive().max(1_000_000), count: z.number().int().min(1).max(64),
}, (args, signal) => desk.inspect(args, signal))
tool('find_tracks', 'Filter an inspection by name. Faders use Live raw values, not dB. Pass next as offset until null.', {
  id: z.uuid(), contains: z.string().max(100).optional(), offset,
}, args => desk.find(args))
tool('diff_mix', 'Compare two handles. expected lists exact changed field paths, e.g. track path + .mixer.volume.value. Checks changed fields, not intended values. Counts cover every page.', {
  before: z.uuid(), after: z.uuid(), expected: z.array(z.string().max(180)).max(16).optional(), offset,
}, args => desk.diff(args))
await server.connect(new StdioServerTransport())
