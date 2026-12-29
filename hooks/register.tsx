import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, TurnUsage } from 'claude-code'

import type { Savings, Spend } from '../types'

// Before each model request of a turn (main loop, every tool step, subagents), send the
// exact request Claude Code is about to send Anthropic to an Emissary proposal-mode
// router, and switch its model to the router's first candidate. Emissary only proposes:
// the request still goes to Anthropic, at Anthropic's URL, on the session's own login.
// Any failure or a slow answer sends the request unchanged. The one exception is a step
// proposed for LOCAL_MODEL when the person set a local server's URL: that one goes to
// their server, with the whole conversation and none of the request's headers.
//
// Two hooks share the work. `http.fetch` sees the request's exact bytes (system prompt,
// tools, every message), so it asks the router and rewrites the model. `turn.step`
// wraps the step, so it reads the response's usage and reports it for the decision.
//
// Claude Code keeps the conversation on Anthropic's side: a thread's first request
// carries everything, and each later one only what is new ("thread": continue). For
// those, the router is sent the same request with the whole conversation, from the
// session's own history, and the system prompt and tools of the thread's first request.
//
// A band above the prompt shows what the turn cost as routed against the same tokens on
// the router's default model alone, priced with the router's own prices. It is an
// estimate: a single model would have read more from its prompt cache and written
// answers of its own length. A local server reports a conversation it has not seen as all
// new input, so a local step is compared with the default model reading what the loop
// already held from its cache.

const ROUTE_TIMEOUT_MS = 1500
// Request headers that carry a credential never leave for Emissary.
const CREDENTIAL_HEADERS = new Set(['authorization', 'x-api-key', 'cookie', 'proxy-authorization'])

// The model a local server runs. Anthropic has no such model, so without a server it is
// passed over.
const LOCAL_MODEL = 'qwen4-35b-a3b'
// Claude Code asks for up to 128,000 output tokens. The router counts them against a
// model's context window, which would rule out every local server of that size or less.
const LOCAL_MAX_TOKENS = 8000

type Candidate = { model: string; model_id?: string; effort?: string }
type Proposal = { decision_id: string; reason?: string; candidates: Candidate[] }
// One model request of a turn in flight, waiting for the decision its send was given.
type Step = {
  loop: string
  agentId?: string
  sent?: boolean
  decisionId?: string
  candidates?: Candidate[]
  // Which candidate the step is on: a failed send moves it to the next, then the default.
  pick: number
  // Set when the last send changed a thread's model or effort, which Anthropic refuses
  // with a 400, or continued from a local answer, which Anthropic never saw and refuses
  // with a 404: the engine's resend as a new thread stays on the same candidate.
  expectsThreadResend?: boolean
  // Whether the last send went to the local server.
  isLocal?: boolean
}
// What a thread was created with: Anthropic refuses a continuation that changes them.
type ThreadPin = { model: unknown; output_config: unknown }
type Prefix = { system?: unknown; tools?: unknown }
// Dollars per million tokens.
type Price = { input: number; output: number; cacheRead: number; cacheWrite: number }
type RouterModel = { name: string; model_id?: string; input_per_mtok: number; output_per_mtok: number; cache_read_per_mtok: number; cache_write_per_mtok: number }
type Pricing = { baselineModel: string; baselineModelId: string; baseline: Price; byModelId: Map<string, Price> }

const savings = atom({ plugin: 'emissary-router', key: 'savings' } as const, null)
const NO_SPEND: Spend = { routed: 0, baseline: 0 }

const costOf = (price: Price, usage: TurnUsage) =>
  (usage.input_tokens * price.input +
    usage.output_tokens * price.output +
    usage.cache_read_input_tokens * price.cacheRead +
    usage.cache_creation_input_tokens * price.cacheWrite) /
  1e6
const inputOf = (usage: TurnUsage) => usage.input_tokens + usage.cache_read_input_tokens + usage.cache_creation_input_tokens
const withCached = (usage: TurnUsage, held: number): TurnUsage => {
  const cached = Math.min(inputOf(usage), held)
  return { ...usage, input_tokens: inputOf(usage) - cached, cache_read_input_tokens: cached, cache_creation_input_tokens: 0 }
}
const add = (spend: Spend, routed: number, baseline: number): Spend => ({
  routed: spend.routed + routed,
  baseline: spend.baseline + baseline,
})
const dollars = (amount: number) => `$${amount.toFixed(amount < 1 ? 4 : 2)}`

// Anthropic's API ids use dashes ("claude-haiku-5-5"); routers may list "claude-haiku-5.5".
const anthropicModelId = (id: string) => (id.startsWith('claude-') ? id.replace(/\./g, '-') : id)

const isLocal = (candidate: Candidate) => (candidate.model_id ?? candidate.model) === LOCAL_MODEL
const localMaxTokens = (request: Record<string, unknown>) =>
  typeof request.max_tokens === 'number' ? Math.min(request.max_tokens, LOCAL_MAX_TOKENS) : LOCAL_MAX_TOKENS

type Emissary = { baseUrl: string; router: string; headers: Record<string, string> }

// Refusals the person has to act on, each said in a toast at most every ALERT_EVERY_MS
// and kept on the status line. Routing is paused meanwhile: steps keep their model.
const ALERT_EVERY_MS = 10 * 60 * 1000
const REFUSALS: Record<number, string> = {
  402: 'Emissary: out of credits for routing fees, so routing is paused. Add credits at https://www.withemissary.com/app/settings',
  401: "Emissary: the API key was refused, so routing is paused. Check the key in the emissary-router plugin's settings.",
  404: "Emissary: router not found, so routing is paused. Check the router name in the emissary-router plugin's settings.",
}
const alertedAt = new Map<number, number>()
async function alertRefusal($: EngineInterface, status: number) {
  const text = REFUSALS[status === 403 ? 401 : status]
  if (!text) return
  $.ui.status(text)
  const now = await $.clock.now()
  if (now - (alertedAt.get(status) ?? -Infinity) < ALERT_EVERY_MS) return
  alertedAt.set(status, now)
  $.ui.toast(text)
}

// The router's prices, read once; a failed read is tried again on the next step.
let pricing: Promise<Pricing | undefined> | undefined
function loadPricing($: EngineInterface, emissary: Emissary) {
  pricing ??= $.http
    .fetch(`${emissary.baseUrl}/v1/routers/${encodeURIComponent(emissary.router)}`, { headers: emissary.headers })
    .then(r => {
      const config = r.ok ? (JSON.parse(r.text) as { default: string; target_models: RouterModel[] }) : undefined
      const byName = new Map<string, Price>()
      const byModelId = new Map<string, Price>()
      for (const m of config?.target_models ?? []) {
        const price = { input: m.input_per_mtok, output: m.output_per_mtok, cacheRead: m.cache_read_per_mtok, cacheWrite: m.cache_write_per_mtok }
        byName.set(m.name, price)
        byModelId.set(anthropicModelId(m.model_id ?? m.name), price)
      }
      const baseline = config && byName.get(config.default)
      if (!config || !baseline) throw new Error('no prices')
      const fallback = config.target_models.find(m => m.name === config.default)
      return { baselineModel: config.default, baselineModelId: anthropicModelId(fallback?.model_id ?? config.default), baseline, byModelId }
    })
    .catch(() => {
      pricing = undefined
      return undefined
    })
  return pricing
}

// Adds a step's cost to the turn's and the session's. A subagent's steps count toward
// the main loop's turn they ran in. `baselineUsage` is what the default model alone would
// have used.
async function record($: EngineInterface, emissary: Emissary, turnId: string, isMain: boolean, usage: TurnUsage, baselineUsage: TurnUsage) {
  const prices = await loadPricing($, emissary)
  const price = prices?.byModelId.get(usage.model)
  if (!prices || !price) return
  const routed = costOf(price, usage)
  const baseline = costOf(prices.baseline, baselineUsage)
  await update($, savings, (last: Savings | null) => {
    const isNewTurn = !last || (isMain && last.turnId !== turnId)
    return {
      baselineModel: prices.baselineModel,
      turnId: isNewTurn ? turnId : last.turnId,
      turnRouted: (!isNewTurn && last.turnRouted === true) || usage.model !== prices.baselineModelId,
      turn: add(isNewTurn ? NO_SPEND : last.turn, routed, baseline),
      session: add(last?.session ?? NO_SPEND, routed, baseline),
    }
  })
}

const isBillingHeader = (text: unknown): text is string => typeof text === 'string' && text.startsWith('x-anthropic-billing-header:')

// A field of the billing header Claude Code puts first in a request's system prompt
// ("x-anthropic-billing-header: ...; cc_prev_req=req_...; cc_is_subagent=true").
function billingField(request: Record<string, unknown>, name: string) {
  const first = Array.isArray(request.system) ? (request.system[0] as { text?: unknown } | undefined) : undefined
  const header = isBillingHeader(first?.text) ? first.text : ''
  return new RegExp(`(?:^|[;:]\\s*)${name}=([^;\\s]+)`).exec(header)?.[1]
}

// Every string in a request's messages, for finding a subagent's prompt in it.
function textsOf(value: unknown, into: string[] = []): string[] {
  if (typeof value === 'string') into.push(value)
  else if (Array.isArray(value)) value.forEach(v => textsOf(v, into))
  else if (value && typeof value === 'object') Object.values(value).forEach(v => textsOf(v, into))
  return into
}

// The step a model request belongs to, by what the request carries; undefined when it
// can't be told, and the request then goes out unrouted.
//
// A request names its loop's previous request (cc_prev_req, which a retry repeats), so
// it belongs to that loop's waiting step: a loop runs one step at a time. A loop's first
// request names none, nor does its retry: the main loop's is the one not marked as a
// subagent's, and a subagent's is matched by its prompt when several are waiting.
async function stepFor($: EngineInterface, request: Record<string, unknown>, waiting: Step[], loopOfRequest: Map<string, string>) {
  const previous = billingField(request, 'cc_prev_req')
  const loop = previous === undefined ? undefined : loopOfRequest.get(previous)
  if (loop !== undefined) return waiting.find(s => s.loop === loop)
  if (billingField(request, 'cc_is_subagent') !== 'true') return waiting.find(s => s.loop === 'main')
  const subagents = waiting.filter(s => s.loop !== 'main')
  if (subagents.length <= 1) return subagents[0]
  const text = textsOf(request.messages).join('\n')
  const matches: Step[] = []
  for (const step of subagents) {
    const history = await $.session.messages({ agentId: step.agentId })
    const prompt = 'deny' in history ? undefined : history.find(m => m.role === 'user')?.text?.trim().slice(0, 500)
    if (prompt && text.includes(prompt)) matches.push(step)
  }
  return matches.length === 1 ? matches[0] : undefined
}

export const register: Register = (on, options) => {
  const apiKey = typeof options.api_key === 'string' ? options.api_key : ''
  const router = typeof options.router === 'string' ? options.router : 'claude-code'
  const baseUrl = (typeof options.base_url === 'string' ? options.base_url : 'https://api.withemissary.com').replace(/\/+$/, '')
  const localUrl = typeof options.local_url === 'string' ? options.local_url.trim().replace(/\/+$/, '') : ''
  const emissaryHeaders = { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` }
  const emissary: Emissary = { baseUrl, router, headers: emissaryHeaders }

  // Steps whose request has not been sent yet, oldest first. Only these are routed, so
  // the engine's side requests (titles, token counts) go out untouched.
  const waiting: Step[] = []
  // The system prompt and tools of each loop's latest full request: the main loop's,
  // and each subagent's.
  const prefixes = new Map<string, Prefix>()
  // Each loop's current thread, as this mod last created it.
  const threads = new Map<string, ThreadPin>()
  // Anthropic's id for each loop's latest request, and the reverse, so a request that
  // names it (cc_prev_req) is matched to its loop.
  const loopOfRequest = new Map<string, string>()
  const lastRequestOf = new Map<string, string>()
  // How many tokens each loop's conversation held after its latest step.
  const contextOf = new Map<string, number>()

  on('turn.step', async function* ($, e, next) {
    if (!apiKey) return yield* next(e)
    const step: Step = { loop: e.agentId ?? 'main', agentId: e.agentId, pick: 0 }
    waiting.push(step)
    let response
    try {
      response = yield* next(e)
    } finally {
      const at = waiting.indexOf(step)
      if (at !== -1) waiting.splice(at, 1)
    }
    // A local server may call its model by another name. A Claude one means that a retry
    // this hook could not match to its step answered instead.
    const isLocalAnswer = step.isLocal === true && response.usage?.model.startsWith('claude-') === false
    const stepUsage = response.usage && isLocalAnswer ? { ...response.usage, model: LOCAL_MODEL } : response.usage
    if (stepUsage) {
      const baselineUsage = isLocalAnswer ? withCached(stepUsage, contextOf.get(step.loop) ?? 0) : stepUsage
      contextOf.set(step.loop, inputOf(stepUsage) + stepUsage.output_tokens)
      await record($, emissary, e.turnId, e.agentId === undefined, stepUsage, baselineUsage).catch(() => undefined)
    }
    if (step.decisionId && stepUsage) {
      const { model: answeredBy, ...usage } = stepUsage
      const served = step.candidates?.find(c => anthropicModelId(c.model_id ?? c.model) === answeredBy)?.model ?? answeredBy
      $.ui.log(`emissary: ${step.candidates?.[0]?.model} proposed, ${served} answered`)
      // The endpoint is idempotent, so a lost report needs no retry bookkeeping.
      void $.http
        .fetch(`${baseUrl}/v1/route/${encodeURIComponent(step.decisionId)}/usage`, {
          method: 'POST',
          headers: emissaryHeaders,
          body: JSON.stringify({ model: served, usage, status: 200 }),
        })
        .catch(() => undefined)
    }
    return response
  })

  on('http.fetch', async ($, e, next) => {
    if (!apiKey || next.origin.plugin !== 'engine') return next(e)
    const body = e.init?.body
    if (e.init?.method !== 'POST' || typeof body !== 'string' || !new URL(e.url).pathname.endsWith('/v1/messages')) return next(e)
    let request: Record<string, unknown>
    try {
      request = JSON.parse(body)
    } catch {
      return next(e)
    }
    const thread = request.thread as { type?: string } | undefined
    // A step's model requests carry a thread; the engine's side requests do not. A step
    // stays waiting until it ends, so a resend of it (a retry) meets the same step.
    if (!thread) return next(e)
    const step = await stepFor($, request, waiting, loopOfRequest)
    if (!step) return next(e)
    const isResend = step.sent === true
    step.sent = true
    // Only the expected thread refusal resends on the same candidate; any other resend
    // follows a failure, so the step moves down the router's ranking.
    if (isResend) {
      if (step.expectsThreadResend) step.expectsThreadResend = false
      else step.pick += 1
    }
    let routeBody = request
    if (thread?.type === 'continue') {
      const history = await $.session.messages({ as: 'api', agentId: step.agentId })
      const prefix = prefixes.get(step.loop) ?? {}
      if (!('deny' in history)) {
        routeBody = { ...request, system: prefix.system ?? request.system, tools: prefix.tools ?? request.tools, messages: history }
      }
    } else {
      prefixes.set(step.loop, { system: request.system, tools: request.tools })
    }
    const headers = Object.fromEntries(
      Object.entries(e.init.headers ?? {}).filter(([name, value]) => !CREDENTIAL_HEADERS.has(name.toLowerCase()) && value !== '[redacted]'),
    )
    // The rewritten body has another length; the engine sets its own.
    const { 'content-length': _length, ...sendHeaders } = e.init.headers ?? {}
    // A subagent's loop has its own prompt cache, so its own session.
    const sessionId = await $.session.id()
    let refused = false
    const ask = isResend && step.decisionId
      ? Promise.resolve<Proposal | undefined>({ decision_id: step.decisionId, candidates: step.candidates ?? [] })
      : $.http
      .fetch(`${baseUrl}/v1/route`, {
        method: 'POST',
        headers: emissaryHeaders,
        body: JSON.stringify({ router, body: localUrl ? { ...routeBody, max_tokens: localMaxTokens(request) } : routeBody, headers, session_id: step.agentId ? `${sessionId}:${step.agentId}` : sessionId }),
      })
      .then(async r => {
        if (r.ok) {
          const answer = JSON.parse(r.text) as Proposal
          return localUrl ? answer : { ...answer, candidates: answer.candidates.filter(c => !isLocal(c)) }
        }
        refused = true
        await alertRefusal($, r.status)
        return undefined
      })
      .catch(() => undefined)
    const proposal = await Promise.race([ask, $.clock.sleep(ROUTE_TIMEOUT_MS).then(() => undefined)])
    const choose = async (): Promise<Candidate | undefined> => {
      // Past the end of the ranking, the router's default.
      const isPastEnd = (isResend || step.pick > 0) && step.pick >= (proposal?.candidates.length ?? 0)
      const fallback = isPastEnd ? await loadPricing($, emissary) : undefined
      return proposal?.candidates[step.pick] ?? (fallback ? { model: fallback.baselineModel, model_id: fallback.baselineModelId } : proposal?.candidates.at(-1))
    }
    let chosen = await choose()
    const pin = threads.get(step.loop)
    const send = async (routed: Record<string, unknown>) => {
      step.isLocal = false
      const response = await next({ ...e, init: { ...e.init, headers: sendHeaders, body: JSON.stringify(routed) } })
      if (localUrl && thread.type === 'continue' && 'value' in response && response.value?.status === 404) step.expectsThreadResend = true
      // Only an answered request becomes the one the loop's next names; a refused one's
      // resend names the same request as before.
      const answered = 'value' in response && response.value?.ok === true
      const requestId = answered ? response.value?.headers['request-id'] : undefined
      if (requestId) {
        const replaced = lastRequestOf.get(step.loop)
        if (replaced) loopOfRequest.delete(replaced)
        lastRequestOf.set(step.loop, requestId)
        loopOfRequest.set(requestId, step.loop)
      }
      return response
    }
    const why = step.pick > 0 ? 'fallback after a failed send' : (proposal?.reason ?? 'proposed')
    if (proposal && chosen && isLocal(chosen)) {
      // Always the session's history, even when the request carries every message: the
      // two differ in form, and one form keeps the local server's prompt cache.
      const messages = await $.session.messages({ as: 'api', agentId: step.agentId })
      // Unknown after the plugin reloads mid-session: a continuation carries neither the
      // system prompt nor the tools, and the local model can't work without them.
      const prefix = prefixes.get(step.loop)
      if (prefix && !('deny' in messages)) {
        step.decisionId = proposal.decision_id
        step.candidates = proposal.candidates
        step.isLocal = true
        $.ui.status(`emissary: ${LOCAL_MODEL} on your local server (${why})`)
        const { system, tools } = prefix
        const body = {
          model: LOCAL_MODEL,
          max_tokens: localMaxTokens(request),
          stream: request.stream,
          // The billing header changes with every request, which would undo that cache.
          system: Array.isArray(system) ? system.filter(block => !isBillingHeader(block?.text)) : system,
          tools,
          messages,
        }
        // Only these headers: the engine's own carry the person's Claude login.
        return next({ url: `${localUrl}/v1/messages`, init: { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } })
      }
      step.pick += 1
      chosen = await choose()
      if (chosen && isLocal(chosen)) chosen = undefined
    }
    if (!proposal || !chosen) {
      if (!refused) $.ui.status('emissary: no proposal in time, kept the model')
      // A continuation keeps what its thread was created with; a new thread the session's.
      return send(thread.type === 'continue' && pin ? { ...request, ...pin } : request)
    }

    step.decisionId = proposal.decision_id
    step.candidates = proposal.candidates
    const model = anthropicModelId(chosen.model_id ?? chosen.model)
    const routed: Record<string, unknown> = { ...request, model }
    // The proposed effort replaces one the request already carries; none is added, so a
    // model that takes no effort is never sent one.
    const config = request.output_config
    if (chosen.effort && config && typeof config === 'object' && 'effort' in config) {
      routed.output_config = { ...config, effort: chosen.effort }
    }
    const created = { model: routed.model, output_config: routed.output_config }
    // A continuation that changes the thread's model or effort is refused with a 400, and
    // the engine resends the step as a new thread, which this hook routes with the same
    // candidate. That one refused request is the price of a switch.
    const current = pin ?? { model: request.model, output_config: request.output_config }
    const isThreadSwitch =
      thread.type === 'continue' &&
      (current.model !== created.model || JSON.stringify(current.output_config) !== JSON.stringify(created.output_config))
    if (thread.type !== 'continue') threads.set(step.loop, created)
    $.ui.status(`emissary: ${model}${chosen.effort ? ` @${chosen.effort}` : ''} (${why})`)
    const response = await send(routed)
    if ('value' in response && response.value?.status === 400 && isThreadSwitch) step.expectsThreadResend = true
    return response
  }).catch(($, e, next) => next(e)) // A routing failure never holds a request back.

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const last = await read($, savings)
    if (e.props.hasSurvey || !last || last.session.baseline === 0) return next(e)
    const { Text } = $.ui.resolve(e)
    const percentSaved = (spend: Spend) => Math.round((1 - spend.routed / spend.baseline) * 100)
    // The turn's comparison only when a step ran off the default; otherwise it reads 0%.
    if (!last.turnRouted || last.turn.baseline === 0) {
      return <Text dimColor>Emissary: session {percentSaved(last.session)}% saved</Text>
    }
    return (
      <Text dimColor>
        Emissary: this turn {dollars(last.turn.routed)} vs {dollars(last.turn.baseline)} on {last.baselineModel} alone (
        {percentSaved(last.turn)}% saved) · session {percentSaved(last.session)}% saved
      </Text>
    )
  })
}
