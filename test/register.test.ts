import { expect, test } from 'claude-code/testing'
import { ANTHROPIC, HISTORY, LOCAL, create, engine, proceed, subagent, usage } from './harness'

const CLAUDE = [{ model: 'claude-haiku-5.5' }, { model: 'claude-opus-5.5' }]
const HAIKU_USAGE = usage('claude-haiku-5-5', 1000, 100)
const routes = (run: ReturnType<typeof engine>) => run.sent.map(s => [s.url, s.body.model])

test('a failed send moves to the next candidate', async () => {
  const run = engine({}, CLAUDE)
  await run.step([[create, 500], [create, 200]], HAIKU_USAGE)
  expect(routes(run)).toEqual([[ANTHROPIC, 'claude-haiku-5-5'], [ANTHROPIC, 'claude-opus-5-5']])
})

test('a refused thread switch keeps its candidate', async () => {
  const run = engine({}, CLAUDE)
  await run.step([[proceed, 400], [create, 200]], HAIKU_USAGE)
  expect(routes(run)).toEqual([[ANTHROPIC, 'claude-haiku-5-5'], [ANTHROPIC, 'claude-haiku-5-5']])
})

const LOCAL_MESSAGES = `${LOCAL}/v1/messages`
const QWEN_USAGE = usage('qwen4-35b-a3b', 1500, 50)

test('a Qwen step goes to the local server with the whole conversation and no credentials', async () => {
  const run = engine({ local_url: ` ${LOCAL}/ ` })
  await run.step([[create, 200]], QWEN_USAGE)
  await run.step([[proceed, 200]], QWEN_USAGE)
  for (const sent of run.sent) {
    expect(sent.url).toBe(LOCAL_MESSAGES)
    expect(sent.headers).toEqual({ 'content-type': 'application/json' })
    expect(sent.body).toEqual({
      model: 'qwen4-35b-a3b', max_tokens: 8000, stream: true,
      system: [{ type: 'text', text: 'You are Claude Code.' }], tools: [{ name: 'Read' }], messages: HISTORY,
    })
  }
  expect(run.sent).toHaveLength(2)
  expect(run.statuses.at(-1)).toBe('emissary: qwen4-35b-a3b on your local server (cheapest_confident)')
})

test('the router is asked with the local output limit; Claude keeps its own', async () => {
  const run = engine({ local_url: LOCAL }, CLAUDE)
  await run.step([[create, 200]], HAIKU_USAGE)
  expect(run.asked[0].max_tokens).toBe(8000)
  expect(run.sent[0]?.body.max_tokens).toBe(32000)
})

test('without a local server Qwen is passed over and the router is asked as before', async () => {
  const run = engine()
  await run.step([[create, 200]], HAIKU_USAGE)
  expect(routes(run)).toEqual([[ANTHROPIC, 'claude-haiku-5-5']])
  expect(run.asked[0].max_tokens).toBe(32000)
})

test('a conversation that cannot be read stays on Claude', async () => {
  const run = engine({ local_url: LOCAL })
  run.world.history = { deny: 'gone' }
  await run.step([[create, 200]], HAIKU_USAGE)
  expect(routes(run)).toEqual([[ANTHROPIC, 'claude-haiku-5-5']])
})

for (const failure of ['refused', 400, 404, 500] as const) {
  test(`a local server that answers ${failure} hands the step to Claude`, async () => {
    const run = engine({ local_url: LOCAL })
    await run.step([[create, 200]], QWEN_USAGE)
    await run.step([[proceed, failure], [proceed, 200]], HAIKU_USAGE)
    expect(routes(run).slice(1)).toEqual([[LOCAL_MESSAGES, 'qwen4-35b-a3b'], [ANTHROPIC, 'claude-haiku-5-5']])
  })
}

test('the thread Anthropic never saw is resent on the same candidate', async () => {
  const run = engine({ local_url: LOCAL }, CLAUDE)
  await run.step([[proceed, 404], [create, 200]], HAIKU_USAGE)
  expect(routes(run)).toEqual([[ANTHROPIC, 'claude-haiku-5-5'], [ANTHROPIC, 'claude-haiku-5-5']])
})

test('the same holds when the router did not answer', async () => {
  const run = engine({ local_url: LOCAL }, CLAUDE)
  run.world.routeFailures = 1
  await run.step([[proceed, 404], [create, 200]], HAIKU_USAGE)
  expect(routes(run)[1]).toEqual([ANTHROPIC, 'claude-haiku-5-5'])
})

test('without a local server a 404 moves on as before', async () => {
  const run = engine({}, CLAUDE)
  await run.step([[proceed, 404], [create, 200]], HAIKU_USAGE)
  expect(routes(run)[1]).toEqual([ANTHROPIC, 'claude-opus-5-5'])
})

// Millionths of a dollar.
const micro = (spend: { routed: number; baseline: number }) => [Math.round(spend.routed * 1e6), Math.round(spend.baseline * 1e6)]

test('a local step is free, against a default model that had the conversation cached', async () => {
  const run = engine({ local_url: LOCAL })
  // The first step falls back to haiku and leaves 1,100 tokens of conversation. The
  // local one reads 1,500: 1,100 at the cache price, 400 as new input.
  await run.step([[create, 500], [create, 200]], HAIKU_USAGE)
  expect(micro(run.savings().turn)).toEqual([150, 6000])
  await run.step([[proceed, 200]], usage('some-local-name', 1500, 50))
  expect(micro(run.savings().turn)).toEqual([150, 6000 + 1100 * 0.2 + 400 * 4 + 50 * 20])
  expect(run.reports.at(-1)).toMatchObject({ model: 'qwen4-35b-a3b', usage: { input_tokens: 1500 } })
})

test('a local answer cut short is priced as the Claude model that replaced it', async () => {
  const run = engine({ local_url: LOCAL })
  await run.step([[create, 200], [create, 200]], HAIKU_USAGE)
  expect(micro(run.savings().turn)).toEqual([150, 6000])
  expect(run.reports[0].model).toBe('claude-haiku-5.5')
})

test('a retry the plugin does not see is priced as the Claude model that answered', async () => {
  const run = engine({ local_url: LOCAL })
  await run.step([[create, 404], [{ ...create, thread: undefined }, 200]], HAIKU_USAGE)
  expect(micro(run.savings().turn)).toEqual([150, 6000])
  expect(run.reports[0].model).toBe('claude-haiku-5.5')
})

test("a subagent's failed first local request goes to the next candidate", async () => {
  const run = engine({ local_url: LOCAL })
  await run.step([[subagent('task A'), 'refused'], [subagent('task A'), 200]], HAIKU_USAGE, 't', 'a')
  expect(routes(run)).toEqual([[LOCAL_MESSAGES, 'qwen4-35b-a3b'], [ANTHROPIC, 'claude-haiku-5-5']])
})

test("a subagent's retry is not taken for another subagent's first request", async () => {
  const run = engine({ local_url: LOCAL })
  run.world.histories = { a: [{ role: 'user', text: 'task A' }], b: [{ role: 'user', text: 'task B' }] }
  let finishA = () => {}
  const isADone = new Promise<void>(resolve => (finishA = resolve))
  let b: Promise<void> | undefined
  const startB = () => {
    b = run.step([[subagent('task B'), 200, () => isADone]], QWEN_USAGE, 't', 'b')
  }
  await run.step([[subagent('task A'), 'refused'], [subagent('task A'), 200, startB]], HAIKU_USAGE, 't', 'a')
  finishA()
  await b
  expect(routes(run)).toEqual([[LOCAL_MESSAGES, 'qwen4-35b-a3b'], [ANTHROPIC, 'claude-haiku-5-5'], [LOCAL_MESSAGES, 'qwen4-35b-a3b']])
  expect(run.sent[2]?.body.messages).toEqual(run.world.histories.b)
})

test('a continuation whose system prompt and tools are unknown stays on Claude', async () => {
  // As after the plugin reloads in the middle of a session.
  const run = engine({ local_url: LOCAL })
  await run.step([[proceed, 200]], HAIKU_USAGE)
  expect(routes(run)).toEqual([[ANTHROPIC, 'claude-haiku-5-5']])
})
