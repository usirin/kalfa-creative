# Kalfa Creative

Inspect an Ableton Live Set, compare two passes, or send a short clip to a listening model. The read-only MCP server works without Pi or an OpenAI account. The Pi commands keep playback, capture and sending audio out of the MCP tool list.

## Inspect Live from Code Mode

Use Node 22 or newer. Run `npm ci` in this checkout. Enable the [AbletonJS](https://www.npmjs.com/package/ableton-js) 4.1.0 Remote Script in Live. Only one client can own its reply port. Don't run other AbletonJS clients during a check.

Start the stdio server with `node packages/ableton-mcp/src/server.mjs`. To register it in a trusted Pi project, run the following from that project with an absolute path to the checkout:

```sh
pi mcp add kalfa-live -l --exposure codemode -- node /path/to/kalfa-creative/packages/ableton-mcp/src/server.mjs
```

With Live stopped, run this in Code Mode. It reads four bars starting at bar 9. The full snapshot stays in server memory. Only the returned fields enter the conversation.

```js
const mix = (await tools.mcp__kalfa_live__inspect_mix({bar: 9, count: 4})).structuredContent
store('before', mix.id)
const page = (await tools.mcp__kalfa_live__find_tracks({id: mix.id, contains: 'bass'})).structuredContent
return {tracks: mix.tracks, matching: page.total, first: page.rows[0]?.path}
```

After an edit, inspect the same bars again:

```js
const next = (await tools.mcp__kalfa_live__inspect_mix({bar: 9, count: 4})).structuredContent
return (await tools.mcp__kalfa_live__diff_mix({before: load('before'), after: next.id})).structuredContent
```

- `expected` on `diff_mix` accepts exact field paths, for example a returned track path plus `.mixer.volume.value`. It checks **which fields** changed, not whether their values are right. An edit to a second fader also counts. Pass `next` as `offset` for further pages. Counts cover all pages.
- Handles expire after five minutes, eight newer snapshots or a server restart. Don't rely on a stored handle as a permanent Set ID.
- Reads are not atomic. The check covers track order, exposed routing, top-level controls, Arrangement clip metadata and MIDI note digests. It cannot verify hidden plug-in state, rack internals, automation curves or sound. Automated controls report automation state rather than a moving value.

## Listen with Pi

Install FFmpeg. From the repo root, run `pi -e "$PWD"`. For Ableton process audio on macOS 14.2 or newer with Xcode Command Line Tools, first run `npm run build:capture`. Allow system audio access when macOS asks. The helper targets Live only, not the microphone. Live previews can be audible in the capture.

- `/jam 8 | What moves to the foreground?` sends eight seconds of already playing Live output to OpenAI after confirmation. Use GPT-6.3 Astra via OpenAI or OpenAI Codex.
- `/pass 9 4 3` asks to play and capture the same four bars three times **locally**. Use a stopped, constant-tempo 4/4 Arrangement with room for the lead and tail inside the loop. Each pass including margins must fit in 12 seconds. Don't browse sounds or edit during the run. The command never starts Arrangement recording. It attempts to restore both cursor positions unless playback is interrupted. If control is lost, check Live before retrying.
- After one deliberate change, `/pass 9 4` captures one candidate. `/takes check 1 2 3 4` compares it with the three repeats, reports the observed control changes and suggests a time to listen. Use the actual take numbers. This test estimates alignment from two clocks. It cannot account for constant device delay. An unstable baseline means no verdict.
- `/hear 1 4 | Which has a clearer melody?` requests separate approval to send a loudness-matched, randomized A/B to OpenAI. `/takes reveal` shows the order. `/takes clear` discards local takes. They also expire after five minutes. A confirmed provider request may be retried by the provider client.

**Experimental:** `/pass` has simulated transport tests and a real confirmation check, not a verified full playback run. The alternate `/take` path uses the Kalfa Tap AUv2 insert for individual signals. The synthetic host passes; discovery and exact alignment inside Live are unverified. Do not install the test bundle. The offline Python automation writer under `packages/ableton-mcp/automation` writes a new sibling Set, never the original.

## Checks

`npm test` runs the default suite. `npm run check:automation` uses Python 3. On macOS, `npm run check:tap` builds the inserts and checks a synthetic host. Then `npm run check:studio` exercises the local Pi workflow with that host. Neither needs a real recording.

`npm run check:code-mode -- 9 4` reads a stopped Live Set twice and checks that the two snapshots match. Choose bars within the Arrangement and leave the Set unchanged. It does not call a model, play audio or edit the Set.
