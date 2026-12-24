import { register } from '../hooks/register'

// Runs the plugin's hooks against a scripted engine. The test kit can't raise a model
// request as the engine does, so the hooks are called directly.
export const ANTHROPIC = 'https://api.anthropic.com/v1/messages'
export const LOCAL = 'http://127.0.0.1:8080'
export const PRICES = {
  default: 'claude-opus-5.5',
  target_models: [
    { name: 'claude-opus-5.5', input_per_mtok: 4, output_per_mtok: 20, cache_read_per_mtok: 0.2, cache_write_per_mtok: 5 },
    { name: 'claude-haiku-5.5', input_per_mtok: 0.1, output_per_mtok: 0.5, cache_read_per_mtok: 0.01, cache_write_per_mtok: 0.125 },
    { name: 'qwen4-35b-a3b', input_per_mtok: 0, output_per_mtok: 0, cache_read_per_mtok: 0, cache_write_per_mtok: 0 },
  ],
}
export const QWEN_FIRST = [{ model: 'qwen4-35b-a3b' }, { model: 'claude-haiku-5.5' }, { model: 'claude-opus-5.5' }]
export const HISTORY = [{ role: 'user', content: [{ type: 'text', text: 'the whole conversation' }] }]
const BILLING = { type: 'text', text: 'x-anthropic-billing-header: cc_version=1;' }
export const create = {
  model: 'claude-opus-5-5', max_tokens: 32000, stream: true, thread: { type: 'create' }, metadata: { user_id: 'u' },
  system: [BILLING, { type: 'text', text: 'You are Claude Code.' }], tools: [{ name: 'Read' }],
  messages: [{ role: 'user', content: 'hi' }],
}
export const proceed = {
  model: 'claude-opus-5-5', max_tokens: 32000, stream: true, thread: { type: 'continue', previous_message_id: 'msg_1' },
  system: [BILLING], messages: [{ role: 'user', content: 'new only' }],
}
export const usage = (model: string, input: number, output: number, cached = 0) =>
  ({ model, input_tokens: input, output_tokens: output, cache_read_input_tokens: cached, cache_creation_input_tokens: 0 })

// A subagent's first request, which names no previous one.
export const subagent = (prompt: string) => ({
  ...create,
  system: [{ type: 'text', text: 'x-anthropic-billing-header: cc_is_subagent=true;' }, { type: 'text', text: 'You are a subagent.' }],
  messages: [{ role: 'user', content: prompt }],
})

type Sent = { url: string; headers: Record<string, string>; body: any }
// A status, or 'refused' for a connection that fails.
type Answer = number | 'refused'

export function engine(options: Record<string, unknown> = {}, candidates: { model: string; effort?: string }[] = QWEN_FIRST) {
  const hooks: Record<string, any> = {}
  const on = (name: string, ...rest: any[]) => {
    hooks[name] = rest.at(-1)
    return { catch: () => undefined }
  }
  register(on as never, { api_key: 'k', router: 'r', ...options } as never)
  const sent: Sent[] = []
  const reports: any[] = []
  const statuses: string[] = []
  const state = new Map<string, { value: any; version: number }>()
  // histories: a subagent's, by its id. history: what $.session.messages gives. routeFailures: how many of the next asks to the router fail.
  const world = { history: HISTORY as unknown, histories: {} as Record<string, unknown>, routeFailures: 0 }
  const asked: any[] = []
  const answerJson = (value: unknown) => ({ ok: true, status: 200, headers: {}, text: JSON.stringify(value) })
  const $: any = {
    clock: { now: async () => 0, sleep: () => new Promise(() => undefined) },
    session: { id: async () => 's', messages: async ({ agentId = '' }: { agentId?: string } = {}) => world.histories[agentId] ?? world.history },
    ui: { status: (text: string) => void statuses.push(text), log: () => undefined, toast: () => undefined },
    state: {
      get: async (ref: { key: string }) => state.get(ref.key) ?? { value: undefined, version: 0 },
      set: async (ref: { key: string }, value: unknown) => {
        const version = (state.get(ref.key)?.version ?? 0) + 1
        state.set(ref.key, { value, version })
        return { isSet: true, version }
      },
    },
    http: {
      fetch: async (url: string, init: { body?: string }) => {
        if (url.endsWith('/v1/route')) {
          asked.push(JSON.parse(init.body ?? '{}').body)
          if (world.routeFailures-- > 0) throw new Error('router down')
          return answerJson({ decision_id: 'd', reason: 'cheapest_confident', candidates })
        }
        if (url.endsWith('/usage')) reports.push(JSON.parse(init.body ?? '{}'))
        return answerJson(PRICES)
      },
    },
  }
  let requests = 0
  // One step: each request in turn gets its answer, then the step ends with `stepUsage`.
  // `before` runs ahead of its request, for steps that overlap.
  async function step(sends: [request: object, answer: Answer, before?: () => unknown][], stepUsage: object, turnId = 't', agentId?: string) {
    const run = hooks['turn.step']($, { turnId, index: 0, agentId }, async function* () {
      for (const [request, answer, before] of sends) {
        await before?.()
        const next = Object.assign(
          async (e: any) => {
            sent.push({ url: e.url, headers: e.init.headers, body: JSON.parse(e.init.body) })
            if (answer === 'refused') throw new Error('ECONNREFUSED')
            const isAnthropic = e.url === ANTHROPIC
            return { value: { status: answer, ok: answer === 200, isStreaming: true, text: '', headers: isAnthropic ? { 'request-id': `req_${++requests}` } : {} } }
          },
          { origin: { plugin: 'engine' } },
        )
        const init = { method: 'POST', headers: { authorization: '[redacted]', 'x-api-key': 'secret', 'content-type': 'application/json' }, body: JSON.stringify(request) }
        await hooks['http.fetch']($, { url: ANTHROPIC, init }, next).catch(() => undefined)
      }
      return { usage: stepUsage }
    })
    while (!(await run.next()).done) {}
  }
  return { step, sent, asked, reports, statuses, world, savings: () => state.get('savings')?.value }
}
