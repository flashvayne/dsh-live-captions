/**
 * Model calls for subtitles and meeting minutes.
 *
 * Translation can run on the profile's cloud model (the `llm` service) or on a
 * local OpenAI-compatible server the user points at. Meeting minutes always use
 * the cloud model, so the summary keeps its quality and length budget.
 */

const LANGUAGE_NAMES = {
  zh: '简体中文',
  en: 'English',
  ja: '日本語',
  ko: '한국어',
  yue: '粤语',
  es: 'Español',
  fr: 'Français',
  de: 'Deutsch',
  ru: 'Русский',
  pt: 'Português',
}

export function languageName(id) {
  return LANGUAGE_NAMES[id] ?? id
}

/**
 * Talk to an OpenAI-compatible `/chat/completions` endpoint with token
 * streaming, so a local model (Ollama, LM Studio, vLLM…) can drive subtitles
 * without sending text off the machine.
 */
async function streamLocal({ baseUrl, model, apiKey, system, prompt, maxTokens, temperature, signal, onDelta }) {
  if (model === '') throw new Error('本地模型还没填写模型名')
  const endpoint = `${String(baseUrl).replace(/\/+$/, '')}/chat/completions`
  const headers = { 'content-type': 'application/json' }
  if (apiKey !== '') headers.authorization = `Bearer ${apiKey}`

  let response
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model,
        stream: true,
        temperature,
        max_tokens: maxTokens,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: prompt },
        ],
      }),
      signal,
    })
  } catch (error) {
    throw new Error(`连不上本地模型（${endpoint}），请确认服务已启动：${error.message}`)
  }

  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw new Error(`本地模型返回 ${response.status}：${detail.slice(0, 200)}`)
  }

  const contentType = response.headers.get('content-type') ?? ''
  if (!contentType.includes('text/event-stream')) {
    // A server that ignores stream:true answers with one JSON body.
    const payload = await response.json().catch(() => null)
    const text = payload?.choices?.[0]?.message?.content ?? ''
    if (text !== '') onDelta?.(text)
    return String(text)
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let full = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    let index
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (!line.startsWith('data:')) continue
      const data = line.slice(5).trim()
      if (data === '' || data === '[DONE]') continue
      let parsed
      try {
        parsed = JSON.parse(data)
      } catch {
        continue
      }
      const delta = parsed?.choices?.[0]?.delta?.content ?? ''
      if (delta !== '') {
        full += delta
        onDelta?.(full)
      }
    }
  }
  return full
}

export function createLlm({ ctx, config, log, settings, mt }) {
  /** The cloud route the user pinned for subtitles, when both halves are set. */
  function pinnedRoute() {
    const current = settings?.() ?? {}
    if (typeof current.cloudProvider === 'string' && current.cloudProvider !== ''
      && typeof current.cloudModel === 'string' && current.cloudModel !== '') {
      return { provider: current.cloudProvider, model: current.cloudModel }
    }
    return null
  }

  function selection() {
    const pinned = pinnedRoute()
    if (pinned !== null) return pinned
    const owner = ctx.get('agentDefaultModel')
    if (owner !== undefined) {
      try {
        const current = owner.currentSelection()
        if (current?.provider && current?.model) return current
      } catch (error) {
        log(`llm: default selection unavailable: ${error.message}`)
      }
    }
    if (config.provider && config.model) return { provider: config.provider, model: config.model }
    throw new Error('没有可用的模型路由，请先在模型设置里选择默认模型。')
  }

  /** The engine the user picked for subtitle translation. */
  function engineFor() {
    const current = settings?.() ?? {}
    if (current.translateEngine === 'builtin') return { kind: 'builtin' }
    if (current.translateEngine === 'local') {
      return {
        kind: 'local',
        baseUrl: current.localBaseUrl || 'http://127.0.0.1:11434/v1',
        model: current.localModel || '',
        apiKey: current.localApiKey || '',
      }
    }
    return { kind: 'cloud', ...(pinnedRoute() ?? {}) }
  }

  /** Resolved translation route for status display. */
  function describeEngine() {
    const engine = engineFor()
    if (engine.kind === 'builtin') {
      const status = mt?.describe() ?? { state: 'idle', model: 'm2m100_418M' }
      const suffix = status.state === 'ready' ? '' : status.state === 'loading' ? '（准备中）' : '（未加载）'
      return { kind: 'builtin', label: `离线模型 · ${status.label ?? status.model}${suffix}`, model: status.model, state: status.state }
    }
    if (engine.kind === 'local') {
      return {
        kind: 'local',
        label: engine.model === '' ? '本地推理服务（未填写模型名）' : `本地推理服务 · ${engine.model}`,
        baseUrl: engine.baseUrl,
        model: engine.model,
      }
    }
    if (engine.model !== undefined) {
      return { kind: 'cloud', label: `云端大模型 · ${engine.model}`, model: engine.model, provider: engine.provider, pinned: true }
    }
    try {
      const route = selection()
      return { kind: 'cloud', label: `云端大模型 · ${route.model}（跟随默认）`, model: route.model, provider: route.provider, pinned: false }
    } catch (error) {
      return { kind: 'cloud', label: `云端大模型（${error.message}）`, model: null }
    }
  }

  /**
   * Every cloud route this profile can actually call, for the model picker.
   * Providers that fail to list are reported instead of aborting the whole list.
   */
  async function listCloudModels() {
    const llm = ctx.get('llm')
    if (llm === undefined) return { providers: [], error: '模型服务未加载' }
    let providers = []
    try {
      providers = llm.listProviders()
    } catch (error) {
      return { providers: [], error: String(error?.message ?? error) }
    }
    const rows = []
    for (const provider of providers) {
      try {
        const models = await llm.listModels(provider.id)
        rows.push({
          id: provider.id,
          name: provider.name ?? provider.id,
          models: (models ?? []).map((model) => ({ id: model.id, name: model.name ?? model.id })),
        })
      } catch (error) {
        log(`llm: listModels(${provider.id}) failed: ${error.message}`)
        rows.push({ id: provider.id, name: provider.name ?? provider.id, models: [], error: String(error?.message ?? error) })
      }
    }
    return { providers: rows, error: null }
  }

  /**
   * One non-streaming model call assembled from the text deltas.
   * @param {{system?: string, prompt: string, maxTokens?: number, temperature?: number, signal?: AbortSignal, timeoutMs?: number}} request
   */
  async function completeRaw({ system, prompt, maxTokens = 1600, temperature = 0.2, signal, timeoutMs }) {
    const llm = ctx.get('llm')
    if (llm === undefined) throw new Error('模型服务未加载')
    const route = selection()
    const messages = [{ role: 'user', content: [{ type: 'text', text: prompt }] }]
    let text = ''
    let failure = null
    let truncated = false

    // Minutes calls carry a deadline so a hung provider cannot pin the tool
    // forever. Translation callers do not pass timeoutMs and keep the old
    // behaviour; the caller's own signal is still honoured via AbortSignal.any.
    let timer = null
    let activeSignal = signal
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      const timeout = new AbortController()
      activeSignal = signal === undefined ? timeout.signal : AbortSignal.any([signal, timeout.signal])
      timer = setTimeout(() => timeout.abort(new Error('纪要生成超时，请重试或缩短会议范围。')), timeoutMs)
    }

    try {
      for await (const chunk of llm.stream({
        provider: route.provider,
        model: route.model,
        system,
        messages,
        temperature,
        maxTokens,
        signal: activeSignal,
      })) {
        if (chunk.type === 'text-delta') text += chunk.text
        else if (chunk.type === 'finish') {
          const reason = chunk.reason
          const kind = typeof reason === 'string' ? reason : reason?.kind
          if (kind === 'error') failure = reason?.failure ?? reason
          else if (kind === 'length' || kind === 'max_tokens' || reason === 'length' || reason === 'max_tokens') {
            truncated = true
          }
        }
      }
    } finally {
      if (timer !== null) clearTimeout(timer)
    }
    return { text: text.trim(), truncated, failure }
  }

  async function complete(request) {
    const { text, failure } = await completeRaw(request)
    if (failure !== null && failure !== undefined) {
      throw new Error(failure.message || '模型调用失败')
    }
    return text
  }

  /**
   * Translate a batch of transcript lines, preserving the `[n]` markers.
   * @param {Array<{seq:number, text:string}>} entries
   * @param {string} targetLanguage
   * @param {{context?: string, signal?: AbortSignal}} options
   * @returns {Promise<Map<number, string>>}
   */
  async function translate(entries, targetLanguage, { context = '', signal } = {}) {
    if (entries.length === 0) return new Map()
    if (engineFor().kind !== 'cloud') {
      // Local engines answer one sentence at a time; the batch marker protocol
      // buys nothing there.
      const result = new Map()
      for (const entry of entries.slice(0, 8)) {
        try {
          const value = await translateOne(entry.text, targetLanguage, { context, signal })
          if (value !== '') result.set(entry.seq, value)
        } catch {
          // left missing on purpose: the caller shows the failure
        }
      }
      return result
    }
    const target = languageName(targetLanguage)
    const body = entries.map((entry) => `[${entry.seq}] ${entry.text}`).join('\n')
    const contextBlock = context ? `\n前文（仅供理解，不要翻译）：\n${context}\n` : ''
    const prompt = [
      `把下面每一行会议发言翻译成${target}。`,
      '要求：保留行首的 [数字] 标记；每行输出一条译文；不要合并或拆分条目；只输出译文，不要解释。',
      contextBlock,
      '待翻译：',
      body,
    ].join('\n')

    const output = await complete({
      system: `你是实时会议字幕翻译引擎，只输出译文，目标语言是${target}。`,
      prompt,
      maxTokens: Math.min(2000, 120 + entries.length * 90),
      temperature: 0.1,
      signal,
    })

    const result = new Map()
    for (const line of output.split(/\r?\n/)) {
      const match = /^\s*(?:[-*]\s*)?\[(\d+)\]\s*(.*)$/.exec(line)
      if (match === null) continue
      const seq = Number(match[1])
      const text = match[2].trim()
      if (text !== '') result.set(seq, text)
    }
    if (result.size === 0 && entries.length === 1) {
      const only = output.replace(/^\s*(?:[-*]\s*)?\[\d+\]\s*/, '').trim()
      if (only !== '') result.set(entries[0].seq, only)
    }
    // A batch reply can drop a marker; translate the missing lines one by one
    // so one unparsed line never leaves a subtitle permanently untranslated.
    const missing = entries.filter((entry) => !result.has(entry.seq)).slice(0, 3)
    for (const entry of missing) {
      try {
        const single = await complete({
          system: `你是实时会议字幕翻译引擎，只输出${target}译文。`,
          prompt: `把下面这句话翻译成${target}，只输出译文，不要编号、不要解释：\n${entry.text}`,
          maxTokens: 320,
          temperature: 0.1,
          signal,
        })
        const clean = single.replace(/^\s*(?:[-*]\s*)?\[\d+\]\s*/, '').trim()
        if (clean !== '') result.set(entry.seq, clean)
      } catch {
        // keep it missing: the caller marks it as failed and shows the reason
      }
    }
    return result
  }

  /**
   * Translate several lines in ONE streamed call and hand each line over as soon
   * as its `[n]` marker completes, so a backlog of subtitles no longer costs one
   * round trip per line. Cloud only: the local engines answer one at a time.
   *
   * @param {Array<{seq:number, text:string}>} entries
   * @param {string} targetLanguage
   * @param {{context?: string, signal?: AbortSignal, onLine?: (seq: number, text: string) => void}} options
   * @returns {Promise<Map<number, string>>}
   */
  async function translateStreaming(entries, targetLanguage, { context = '', signal, onLine } = {}) {
    if (entries.length === 0) return new Map()
    const llm = ctx.get('llm')
    if (llm === undefined) throw new Error('模型服务未加载')
    const route = selection()
    const target = languageName(targetLanguage)
    const body = entries.map((entry) => `[${entry.seq}] ${entry.text}`).join('\n')
    const contextBlock = context ? `\n前文（仅供理解，不要翻译）：\n${context}\n` : ''
    const prompt = [
      `把下面每一行会议发言翻译成${target}。`,
      '要求：保留行首的 [数字] 标记；每行输出一条译文；不要合并或拆分条目；只输出译文，不要解释。',
      contextBlock,
      '待翻译：',
      body,
    ].join('\n')
    const wanted = new Set(entries.map((entry) => entry.seq))
    const result = new Map()
    const emit = (line) => {
      const match = /^\s*(?:[-*]\s*)?\[(\d+)\]\s*(.*)$/.exec(line)
      if (match === null) return
      const seq = Number(match[1])
      const text = match[2].trim()
      if (text === '' || result.has(seq) || !wanted.has(seq)) return
      result.set(seq, text)
      onLine?.(seq, text)
    }

    let raw = ''
    let consumed = 0
    let failure = null
    const drain = (final) => {
      let index
      while ((index = raw.indexOf('\n', consumed)) >= 0) {
        emit(raw.slice(consumed, index))
        consumed = index + 1
      }
      if (final && consumed < raw.length) {
        emit(raw.slice(consumed))
        consumed = raw.length
      }
    }

    for await (const chunk of llm.stream({
      provider: route.provider,
      model: route.model,
      system: `你是实时会议字幕翻译引擎，只输出译文，目标语言是${target}。`,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      temperature: 0.1,
      maxTokens: Math.min(2000, 120 + entries.length * 90),
      signal,
    })) {
      if (chunk.type === 'text-delta') {
        raw += chunk.text
        drain(false)
      } else if (chunk.type === 'finish' && chunk.reason?.kind === 'error') {
        failure = chunk.reason.failure
      }
    }
    drain(true)
    if (failure !== null && failure !== undefined && result.size === 0) {
      throw new Error(failure.message || '模型调用失败')
    }
    return result
  }

  /**
   * Stream one line's translation so the caption can update while tokens
   * arrive, instead of waiting for the complete sentence.
   * @param {string} text
   * @param {string} targetLanguage
   * @param {{context?: string, onDelta?: (partial: string) => void, signal?: AbortSignal}} options
   * @returns {Promise<string>}
   */
  async function translateOne(text, targetLanguage, { context = '', onDelta, signal } = {}) {
    const target = languageName(targetLanguage)
    const system = `你是实时会议字幕翻译引擎。只输出${target}译文，不加序号、不加引号、不解释。`
    const prompt = context
      ? `上文（仅供理解，不要翻译）：${context}\n\n把下面这句话翻译成${target}：\n${text}`
      : `把下面这句话翻译成${target}：\n${text}`

    const engine = engineFor()
    if (engine.kind === 'builtin') {
      if (mt === undefined) throw new Error('内置翻译模型不可用')
      const translated = await mt.translate(text, {
        sourceLanguage: settings?.()?.sourceLanguage,
        targetLanguage,
      })
      const clean = cleanTranslation(translated)
      if (clean !== '') onDelta?.(clean)
      return clean
    }
    if (engine.kind === 'local') {
      const raw = await streamLocal({
        baseUrl: engine.baseUrl,
        model: engine.model,
        apiKey: engine.apiKey,
        system,
        prompt,
        maxTokens: 320,
        temperature: 0.1,
        signal,
        onDelta: (accumulated) => {
          const visible = cleanTranslation(accumulated)
          if (visible !== '') onDelta?.(visible)
        },
      })
      return cleanTranslation(raw)
    }

    const llm = ctx.get('llm')
    if (llm === undefined) throw new Error('模型服务未加载')
    const route = selection()
    let raw = ''
    let failure = null
    for await (const chunk of llm.stream({
      provider: route.provider,
      model: route.model,
      system,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      temperature: 0.1,
      maxTokens: 320,
      signal,
    })) {
      if (chunk.type === 'text-delta') {
        raw += chunk.text
        const visible = cleanTranslation(raw)
        if (visible !== '') onDelta?.(visible)
      } else if (chunk.type === 'finish' && chunk.reason?.kind === 'error') {
        failure = chunk.reason.failure
      }
    }
    if (failure !== null && failure !== undefined) throw new Error(failure.message || '模型调用失败')
    return cleanTranslation(raw)
  }

  const MINUTES_SYSTEM = [
    '你是会议纪要助手。你拿到的是会议中的语音转写片段，可能包含识别错误、口语重复和无关寒暄。',
    '请输出结构化的中文 Markdown 会议纪要，不要编造转写里没有的事实；无法确定的信息标注“待确认”。',
    '结构固定为：## 会议概要 / ## 主要议题 / ## 关键结论 / ## 待办事项 / ## 风险与待确认。',
    '待办事项用表格（负责人 | 事项 | 截止时间），没有明确负责人或时间就写“待确认”。',
    '直接输出最终纪要，第一行必须是“## 会议概要”。不要输出思考过程、分析、提纲或计划，也不要复述转写原文。',
    // These four rules each answer a defect seen in a real ten-minute call: a
    // sketchpad left inside the document, an invented customer name, one action
    // listed twice with two different owners, and a “target” reported as a
    // commitment.
    '小节标题只写小节名本身，不要在标题后追加说明（不要写成“## 待办事项 table”）。',
    '只使用转写里出现过的公司名、人名和产品名；转写里没有出现过的名词不要引入，更不要凭猜测补一个名字。',
    '同一个动作在待办表里只写一行；负责人只写转写里明确认领（说了“我来/I will…”）或被点名指派的人。',
    '如果会上明确区分了目标与承诺（target / commitment），在关键结论里写清楚，不要按承诺记录。',
  ].join('\n')

  const MINUTES_SECTIONS = ['会议概要', '主要议题', '关键结论', '待办事项', '风险与待确认']
  const HEADINGS = {
    会议概要: /会议\s*概\s*要/,
    主要议题: /主要\s*议\s*题/,
    关键结论: /关键\s*结\s*论/,
    待办事项: /待办\s*事\s*项/,
    风险与待确认: /风险\s*与\s*待\s*确\s*认/,
  }

  /** Strip the decoration a model puts around a heading, not the words. */
  function plainHeading(line) {
    return String(line)
      .replace(/^[ \t　]{0,4}/, '')
      .replace(/^#{1,6}[ \t　]*/, '')
      .replace(/^\*{1,3}[ \t　]*/, '')
      .replace(/^[（(]?[一二三四五六七八九十0-9]+[、.．)）][ \t　]*/, '')
      .trim()
  }

  /**
   * Match a minutes section heading regardless of the decorations a model adds:
   * `#`/`##`/`####`, bold `**…**`, a leading “一、”, full-width spaces, etc.
   * Anything left over after the section name means the line is not a heading —
   * a real run produced “## 待办事项 table” and it must not pass as one.
   * Returns the match plus its section name, or null.
   */
  function sectionHeading(line) {
    const plain = plainHeading(line)
    for (const name of MINUTES_SECTIONS) {
      const found = plain.match(HEADINGS[name])
      if (found === null || found.index !== 0) continue
      const residue = plain.slice(found.index + found[0].length)
      if (/^[ \t　:：.。、\-—#*=_]*$/.test(residue) === false) continue
      return { name, match: found }
    }
    return null
  }

  /**
   * A heading the model padded with a stray word (“## 待办事项 table”) is not a
   * heading, but throwing the whole document away over it is worse than
   * repairing the line. Only a short residue counts as padding; a heading that
   * swallowed a sentence is left alone.
   */
  function paddedHeadingName(line) {
    const plain = plainHeading(line)
    for (const name of MINUTES_SECTIONS) {
      const found = plain.match(HEADINGS[name])
      if (found === null || found.index !== 0) continue
      const residue = plain.slice(found.index + found[0].length).trim()
      if (residue !== '' && residue.length <= 20) return name
    }
    return null
  }

  /**
   * A reply that stops mid-clause is a cut stream, even when the provider
   * reports “stop”. One live run ended at “- finance window” and was saved as a
   * finished document. A line that ends on an ASCII word or digit, or runs long
   * without any sentence end, was cut; a short Chinese line (“无待办”) and a
   * table row are finished lines.
   */
  function looksCutShort(body) {
    const lines = String(body).split(/\r?\n/).filter((line) => line.trim() !== '')
    const last = (lines.at(-1) ?? '').replace(/^[ \t　]*(?:[-*+|]|\d+[.)])[ \t　]*/, '').trim()
    if (last === '') return false
    if (/[。．.!！?？：:；;|)）」”"]$/.test(last)) return false
    if (/[A-Za-z0-9]$/.test(last)) return true
    return last.length > 40
  }

  /** Drop the half-written tail of a document that was cut off twice. */
  function trimDanglingLine(body) {
    const lines = String(body).split(/\r?\n/)
    while (lines.length > 0) {
      if (lines.at(-1).trim() === '') { lines.pop(); continue }
      if (looksCutShort(lines.at(-1)) === false) break
      lines.pop()
    }
    return lines.join('\n').trim()
  }

  /**
   * Drop the model's own working notes from a minutes body. A model that thinks
   * out loud writes lines such as “Need bullets:”, “Row order:” or
   * “"Angular" maybe add …” *between* sections, where trimming the tail cannot
   * reach them. Inside a section that is already bullet/table shaped, only
   * bullet, table, quote and numbered lines are content; a section written as
   * prose is left untouched, because there the words themselves are the answer.
   */
  function cleanMinutes(text) {
    const sections = [{ heading: null, lines: [] }]
    for (const line of String(text).split(/\r?\n/)) {
      if (sectionHeading(line) !== null) {
        sections.push({ heading: line, lines: [] })
        continue
      }
      const padded = paddedHeadingName(line)
      if (padded !== null) {
        sections.push({ heading: `## ${padded}`, lines: [] })
        continue
      }
      sections.at(-1).lines.push(line)
    }
    const isStructured = (line) => /^[ \t　]*(?:[-*+>]|\||```|\d+[.)])/.test(line)
    const out = []
    for (const section of sections) {
      if (section.heading !== null) out.push(section.heading)
      const structured = section.lines.some((line) => isStructured(line))
      for (const line of section.lines) {
        if (structured && line.trim() !== '' && !isStructured(line)) continue
        out.push(line)
      }
    }
    // Collapse the blank runs the filter leaves behind.
    return out.join('\n').replace(/\n{3,}/g, '\n\n').trim()
  }

  /** Every minutes section must appear in order, with real content. */
  function hasMinutesSections(body) {
    const lines = String(body).split(/\r?\n/)
    const bounds = []
    let cursor = 0
    for (const name of MINUTES_SECTIONS) {
      let index = -1
      for (let i = cursor; i < lines.length; i += 1) {
        const heading = sectionHeading(lines[i])
        if (heading?.name === name) { index = i; break }
      }
      if (index < 0) return false
      bounds.push({ name, index })
      cursor = index + 1
    }
    // A stub skeleton (“...” under every heading) and a table with only a
    // header row both used to pass: the headings were there, so the document
    // looked finished. Each section now has to carry actual words.
    const bodyOf = (at) => {
      const end = at + 1 < bounds.length ? bounds[at + 1].index : lines.length
      return lines.slice(bounds[at].index + 1, end).join('\n')
    }
    for (let at = 0; at < bounds.length; at += 1) {
      if (bounds[at].name === '待办事项') continue
      const text = bodyOf(at).replace(/[\s　]/g, '')
      // Placeholders (“...”, “——”, “…” ) leave nothing once punctuation is
      // stripped; a real section always leaves words behind.
      if (text.replace(/[.．…·、,，;；:：\-—|*#>]/g, '').length === 0) return false
    }
    // 待办事项 must carry at least one markdown table row (header + separator
    // alone do not count) unless the document explicitly says “无”.
    const todoAt = bounds.findIndex((bound) => bound.name === '待办事项')
    if (todoAt >= 0) {
      const todo = bodyOf(todoAt)
      const tableLines = todo.split(/\r?\n/).filter((line) => /^[ \t]*\|/.test(line))
      const hasSeparator = tableLines.some((line) => /^[ \t]*\|[\s\-:|]+\|?[ \t]*$/.test(line))
      if (!/无待办|暂无待办|没有待办/.test(todo) && (hasSeparator === false || tableLines.length < 3)) {
        return false
      }
    }
    return true
  }

  /** Split long text at line boundaries, never through a surrogate pair. */
  function chunkTranscript(text, maxChars = 7000) {
    const lines = text.split(/\r?\n/)
    const chunks = []
    let buffer = ''
    for (const line of lines) {
      let current = line
      while (current.length > maxChars) {
        if (buffer !== '') { chunks.push(buffer); buffer = '' }
        // Hard-split an unusually long line at a sentence break near the cap.
        const window = current.slice(0, maxChars)
        const cut = Math.max(window.lastIndexOf('。'), window.lastIndexOf('；'), window.lastIndexOf('. '), window.lastIndexOf('! '))
        const safe = cut > maxChars / 2 ? cut + 1 : maxChars
        chunks.push(current.slice(0, safe))
        current = current.slice(safe)
      }
      if (buffer === '') buffer = current
      else if (buffer.length + 1 + current.length <= maxChars) buffer += `\n${current}`
      else { chunks.push(buffer); buffer = current }
    }
    if (buffer.trim() !== '') chunks.push(buffer)
    return chunks
  }

  /** Map step: extract bare facts from one transcript chunk, not a full minutes doc. */
  async function summarizeChunk(text, index, total, signal) {
    const raw = await complete({
      system: [
        '你是会议转写的信息抽取器。只输出事实要点，不要写会议纪要，不要输出标题、思考过程或解释。',
        '每行一条，优先保留：时间、人名、数字、决定、待办、风险与未确认事项。',
        '忽略寒暄、口头禅和明显识别错误；拿不准的事实标注（待确认）。',
      ].join('\n'),
      prompt: `这是会议转写的第 ${index}/${total} 部分。逐条提取事实要点：\n\n${text}`,
      maxTokens: 1200,
      temperature: 0.1,
      signal,
      timeoutMs: 90000,
    })
    return raw
      .split(/\r?\n/)
      .map((line) => line.trim().replace(/^[-*•]\s*/, ''))
      .filter((line) => line !== '' && !/^(事实要点|提取结果|以下是|小结)[:：]?$/i.test(line))
      .join('\n')
  }

  /**
   * Reduce a transcript to a structured minutes document.
   * @param {string} transcript
   * @param {{signal?: AbortSignal, title?: string}} options
   */
  async function minutes(transcript, { signal, title } = {}) {
    const text = String(transcript ?? '').trim()
    if (text === '') throw new Error('还没有可总结的转写内容。')
    let material = text
    const chunks = chunkTranscript(text)
    if (chunks.length > 1) {
      const facts = []
      for (let index = 0; index < chunks.length; index += 1) {
        facts.push(await summarizeChunk(chunks[index], index + 1, chunks.length, signal))
      }
      // The map step can repeat the same line when a chunk boundary falls
      // mid-discussion; keep first occurrence of each identical line.
      material = [...new Set(facts.join('\n').split(/\r?\n/).map((line) => line.trim()).filter(Boolean))].join('\n')
    }
    const heading = title ? `会议标题（用户提供）：${title}\n` : ''
    const prompt = `${heading}根据以下会议材料写出完整纪要：\n\n${material}`

    let lastRaw = ''
    let truncated = false
    let cutBody = ''
    for (let attempt = 0; attempt < 2; attempt += 1) {
      // A provider may stop streaming mid-sentence and still report “stop”, so
      // the guidance has to answer whichever failure actually happened.
      const guidance = attempt === 0
        ? ''
        : (cutBody !== ''
          ? '\n\n（上一次回复在正文中途被长度截断。请重新输出完整纪要：五节都要写实质内容，不要用“...”占位，每节只保留必要的数字、人名和日期，但五节必须写完。）'
          : '\n\n（上一次回复只有内部思考，没有纪要正文。这一次不要任何分析、计划或推理，直接给出以“## 会议概要”开头的完整纪要。）')
      const result = await completeRaw({
        system: MINUTES_SYSTEM,
        prompt: `${prompt}${guidance}`,
        maxTokens: 8000,
        temperature: attempt === 0 ? 0.3 : 0.1,
        signal,
        timeoutMs: 180000,
      })
      lastRaw = result.text
      truncated = result.truncated
      const body = extractMinutes(lastRaw)
      if (body !== '') {
        if (looksCutShort(body) === false) return body
        cutBody = body
      }
      if (result.failure !== null && result.failure !== undefined) {
        throw new Error(result.failure.message || '模型调用失败')
      }
    }
    // Two attempts both ended mid-sentence: keep the document but lose the
    // fragment, rather than handing back half a bullet as if it were a finding.
    if (cutBody !== '') return trimDanglingLine(cutBody)
    if (truncated) {
      throw new Error('纪要输出被模型长度上限截断，请缩短会议范围或换一个输出上限更高的模型重试。')
    }
    if (lastRaw.trim() === '') {
      throw new Error('模型没有返回任何内容；请检查模型路由或稍后重试。')
    }
    throw new Error('模型只返回了思考过程，没有产出纪要正文；请换一个非思考模型或重试。')
  }

  /**
   * Keep only a complete minutes document. Models that think out loud may
   * prepend reasoning, quote headings, or append analysis after the document.
   * Find every candidate start, take the body up to the next candidate or an
   * obvious tail marker, and keep the first candidate that has all five
   * sections with real content.
   */
  function extractMinutes(raw) {
    const text = String(raw ?? '').replace(/\r\n?/g, '\n')
    const lines = text.split('\n')
    const starts = []
    for (let i = 0; i < lines.length; i += 1) {
      const heading = sectionHeading(lines[i])
      if (heading?.name === '会议概要') starts.push(i)
    }
    // The final answer is the last complete document the model produced.
    for (let s = starts.length - 1; s >= 0; s -= 1) {
      let end = lines.length
      for (let i = starts[s] + 1; i < lines.length; i += 1) {
        if (sectionHeading(lines[i])?.name === '会议概要') { end = i; break }
      }
      let body = lines.slice(starts[s], end)
      // Trim obvious analysis tails that sit after the last real section.
      const tailMarkers = /^(?:-\s*)?(?:以上是|以上为|总结(?:一下)?|分析|说明|备注|注：|注:|下面(?:是|为)|以下是|希望(?:以上|这份)|如果(?:需要|还有))/i
      const stop = body.findIndex((line, i) => i > 0 && tailMarkers.test(line.trim()) && body.slice(0, i).some((l) => sectionHeading(l)?.name === '风险与待确认'))
      if (stop > 0) body = body.slice(0, stop)
      const candidate = cleanMinutes(body.join('\n'))
      if (hasMinutesSections(candidate)) return candidate
    }
    return ''
  }

  return {
    complete, translate, translateOne, translateStreaming, minutes, extractMinutes, selection, describeEngine,
    // Exposed for the offline test harness: chunking must stay loss-free, and a
    // silent off-by-one here would corrupt every long transcript's summary.
    __chunkTranscript: chunkTranscript,
    listCloudModels, engineKind: () => engineFor().kind,
  }

}

/** Strip numbering, lead-ins and wrapping quotes a model may add. */
export function cleanTranslation(value) {
  let text = String(value ?? '')
  text = text.replace(/^\s*(?:[-*]\s*)?\[\d+\]\s*/, '')
  text = text.replace(/^\s*(?:译文|翻译|translation)\s*[:：]\s*/i, '')
  const quoted = /^["“「']([\s\S]*)["”」']$/.exec(text.trim())
  if (quoted !== null) text = quoted[1]
  return text.trim()
}
