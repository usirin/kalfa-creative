// Opt-in integration check. Reads stopped Live only. No model, capture, edits or network.
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { CodemodeSandbox } from '@earendil-works/pi-codemode'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const [bar, count] = process.argv.slice(2).map(Number)
assert([bar, count].every(x => Number.isSafeInteger(x) && x > 0), 'Supply first bar and bar count')
const server = fileURLToPath(new URL('../src/server.mjs', import.meta.url))
const client = new Client({ name: 'studio-check', version: '0.0.1' })
let sandbox
try {
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [server] }))
  const { tools } = await client.listTools()
  assert.deepEqual(tools.map(t => t.name).sort(), ['diff_mix', 'find_tracks', 'inspect_mix'])
  assert(tools.every(t => t.annotations.readOnlyHint))
  sandbox = new CodemodeSandbox({ timeoutMs: 30000, memoryLimitBytes: 16 * 1024 * 1024,
    tools: tools.map(t => ({ name: `mcp__kalfa_live__${t.name}`, execute: async (args, { signal }) => {
      const r = await client.callTool({ name: t.name, arguments: args }, undefined, { signal })
      if (r.isError) throw new Error(r.content[0].text)
      return r
    } })) })
  const script = `
    const scan = async () => (await tools.mcp__kalfa_live__inspect_mix(${JSON.stringify({ bar, count })})).structuredContent
    const a = await scan()
    let rows = 0, offset = 0, solos = 0
    do {
      const page = (await tools.mcp__kalfa_live__find_tracks({id:a.id,offset})).structuredContent
      rows += page.rows.length
      solos += page.rows.filter(t=>t.solo).length
      offset = page.next
    } while (offset !== null)
    const b = await scan()
    const report = (await tools.mcp__kalfa_live__diff_mix({before:a.id,after:b.id})).structuredContent
    return {tracks:a.tracks, returns:a.returns, rows, solos, changed:report.total, matches:report.matches}
  `
  const result = await sandbox.execute(script)
  if (!result.ok) throw new Error(result.error.message)
  console.log(result.value, `${result.calls.length} MCP calls, ${Buffer.byteLength(JSON.stringify(result.value))} result bytes`)
  assert.equal(result.value.rows, result.value.tracks + result.value.returns + 1)
  assert.equal(result.value.changed, 0, 'Live changed or a field is not repeatable')
  assert.equal(result.value.matches, true)
} finally { await sandbox?.close(); await client.close() }
