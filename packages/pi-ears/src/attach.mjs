// Keep audio out of the message store. Only the model request for this exact prompt
// gets a copy, and only through the selected OpenAI route.
export function supportsAudio(model) {
  if (model?.id !== 'gpt-6.3-astra') return false
  return (model.provider === 'openai-codex' && model.baseUrl === 'https://chatgpt.com/backend-api') ||
    (model.provider === 'openai' && model.baseUrl === 'https://api.openai.com/v1')
}

export function attach(payload, model, prompt, clips) {
  if (!supportsAudio(model) || payload?.model !== model.id || !Array.isArray(payload.input)) return
  const last = payload.input.at(-1)
  if (last?.role !== 'user' || !Array.isArray(last.content) || !last.content.some(
    item => item.type === 'input_text' && item.text === prompt
  )) return
  const content = [...last.content]
  for (const [i, clip] of clips.entries()) {
    const { mime, data } = Buffer.isBuffer(clip) ? { mime: 'audio/wav', data: clip } : clip
    if (clips.length > 1) content.push({ type: 'input_text', text: i === 0 ? 'A:' : 'B:' })
    content.push({ type: 'input_audio', audio_url: `data:${mime};base64,${data.toString('base64')}` })
  }
  return { ...payload, input: [...payload.input.slice(0, -1), { ...last, content }] }
}
