import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync, copyFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'

import {
  MIN_MS,
  MIN_TOKENS,
  aggregate,
  claudeProjectDir,
  cleanEffort,
  collect,
  dshStreamEnd,
  dshTokens,
  eligible,
  codexNames,
  isInternalCodexModel,
  jsonLines,
  median,
  opencodeEfforts,
  opencodeNames,
  opencodeMessage,
  opencodeWindows,
  parseClaude,
  parseCodex,
  parseCodexHead,
  parseDsh,
  parseJsonc,
  parsePi,
  piNames,
  piSessionDir,
  piWindows,
  readHead,
  readTail
} from '../reader/reader.mjs'

/** The instant every fixture is timed from (scripts/make-fixtures.mjs). */
const T0 = Date.UTC(2026, 0, 15, 10, 0, 0)

const fixtures = join(dirname(fileURLToPath(import.meta.url)), 'fixtures')
const fixture = (name) => readFileSync(join(fixtures, name), 'utf8')
const rate = (entry) => (entry.tokens * 1000) / entry.ms
const hasSqlite = await import('node:sqlite').then(
  () => true,
  () => false
)
const hasZstd = typeof zlib.zstdCompressSync === 'function'

// --- helpers -----------------------------------------------------------------

test('jsonLines skips what is not a whole record', () => {
  const records = [...jsonLines('{"a":1}\nnot json\n[1,2]\n\n{"b":2}\n{"cut":')]
  assert.deepEqual(records, [{ a: 1 }, { b: 2 }])
})

test('median', () => {
  assert.equal(median([]), null)
  assert.equal(median([3, 1, 2]), 2)
  assert.equal(median([4, 1, 3, 2]), 2.5)
})

test('readTail drops the partial first line of a cut file; readHead the partial last', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-meter-'))
  try {
    const file = join(dir, 'log.jsonl')
    writeFileSync(file, '{"n":1}\n{"n":2}\n{"n":3}\n')
    assert.deepEqual(readTail(file, 1024), { text: '{"n":1}\n{"n":2}\n{"n":3}\n', truncated: false })
    assert.deepEqual(readTail(file, 12), { text: '{"n":3}\n', truncated: true })
    assert.equal(readHead(file, 12), '{"n":1}\n')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('parseJsonc reads comments and trailing commas', () => {
  assert.deepEqual(parseJsonc('{ "a": "// not a comment", /* x */ "b": [1, 2,], }'), {
    a: '// not a comment',
    b: [1, 2]
  })
  assert.equal(parseJsonc('{ nope'), null)
})

test('aggregate applies the noise floor and the period', () => {
  const now = T0 + 60_000
  const since = now - 15 * 60_000
  const entry = (tokens, ms, at, model = 'm', estimated = false, effort = '') => ({ agent: 'pi', model, effort, tokens, ms, at, estimated })
  assert.equal(eligible(entry(MIN_TOKENS - 1, 5000, T0), since, now), false)
  assert.equal(eligible(entry(500, MIN_MS - 1, T0), since, now), false)
  assert.equal(eligible(entry(500, 5000, since - 1), since, now), false)
  const models = aggregate(
    [
      entry(100, 1000, T0),
      entry(300, 1000, T0 + 2000),
      entry(200, 1000, T0 + 1000),
      entry(10, 1000, T0 + 3000),
      entry(400, 2000, T0, 'other', true),
      // The same model at another effort is measured apart.
      entry(900, 1000, T0, 'm', false, 'high')
    ],
    since,
    now
  )
  assert.deepEqual(models, [
    { agent: 'pi', model: 'm', effort: '', tokPerSec: 200, latest: 300, lastAt: T0 + 2000, samples: 3, estimated: false },
    { agent: 'pi', model: 'other', effort: '', tokPerSec: 200, latest: 200, lastAt: T0, samples: 1, estimated: true },
    { agent: 'pi', model: 'm', effort: 'high', tokPerSec: 900, latest: 900, lastAt: T0, samples: 1, estimated: false }
  ])
})

test('effort: what the log names, and nothing for no choice', () => {
  assert.equal(cleanEffort(' high '), 'high')
  assert.equal(cleanEffort('default'), '')
  assert.equal(cleanEffort(''), '')
  assert.equal(cleanEffort(null), '')
  assert.equal(cleanEffort({ level: 'high' }), '')
  assert.equal(cleanEffort('x'.repeat(40)), '')
})

// --- Claude Code ---------------------------------------------------------------

test('claude: project folder name', () => {
  assert.equal(claudeProjectDir('/work/my.repo_x/a-b'), '-work-my-repo-x-a-b')
})

test('claude: blocks collapse by message id, start from api-request or parent', () => {
  const { samples, context, peaks } = parseClaude(fixture('claude/main.jsonl'))
  assert.equal(samples.length, 4)
  const [first, second, side, short] = samples
  // msg_1: two blocks, the larger output_tokens, from the api-request record to the last block.
  assert.deepEqual(
    { tokens: first.tokens, ms: first.ms, at: first.at, model: first.model, effort: first.effort, estimated: first.estimated },
    { tokens: 400, ms: 4000, at: T0 + 4200, model: 'claude-test-1', effort: 'high', estimated: true }
  )
  // msg_2: no requestRef, so from its parent, skipping the attachment.
  assert.deepEqual({ tokens: second.tokens, ms: second.ms }, { tokens: 150, ms: 3000 })
  assert.equal(rate(side), 200)
  assert.equal(eligible(short, T0 - 1000, T0 + 60_000), false)
  // The sidechain's 500k and the synthetic message are not the session's context.
  assert.deepEqual(context, {
    tokens: 61_515,
    model: 'claude-test-1',
    at: T0 + 12_000,
    effort: 'high',
    window: 200_000,
    windowEstimated: true
  })
  assert.equal(peaks.get('claude-test-1'), 62_012)
})

test('claude: a message whose start fell outside the tail is not guessed', () => {
  const lines = fixture('claude/main.jsonl').split('\n')
  const cut = lines.slice(lines.findIndex((line) => line.includes('"uuid":"a2"'))).join('\n')
  const { samples } = parseClaude(cut)
  // msg_1 lost its api-request record and its first block's parent.
  assert.equal(samples.some((entry) => entry.tokens === 400), false)
  assert.equal(samples.some((entry) => entry.tokens === 150), true)
})

test('claude: a request past 200k means the wide window', () => {
  const { context, samples } = parseClaude(fixture('claude/wide.jsonl'))
  assert.equal(context.tokens, 250_000)
  assert.equal(context.window, 1_000_000)
  assert.equal(rate(samples[0]), 100)
  assert.deepEqual([samples[0].effort, context.effort], ['medium', 'medium'])
  const suffixed = parseClaude(fixture('claude/wide.jsonl').replaceAll('claude-test-1', 'claude-test-1[1m]'))
  assert.equal(suffixed.context.window, 1_000_000)
})

// --- Codex -----------------------------------------------------------------------

test('codex: head gives cwd, subagent flag and first model', () => {
  assert.deepEqual(parseCodexHead(fixture('codex/rollout-new.jsonl')), {
    cwd: '/work/alpha',
    subagent: false,
    model: 'gpt-test-1',
    effort: 'high'
  })
  // A child thread is marked by where it came from, or only by having a parent.
  assert.equal(parseCodexHead(fixture('codex/rollout-subagent.jsonl')).subagent, true)
  assert.equal(parseCodexHead(fixture('codex/rollout-child.jsonl')).subagent, true)
  assert.equal(parseCodexHead(fixture('codex/rollout-old.jsonl')).subagent, false)
})

test('codex: internal model names are told from chosen ones', () => {
  assert.equal(isInternalCodexModel('codex-auto-review'), true)
  assert.equal(isInternalCodexModel('gpt-test-1'), false)
  assert.equal(isInternalCodexModel('gpt-test-codex'), false)
  assert.equal(isInternalCodexModel(undefined), false)
})

test('codex: a response is timed without the tool run that follows it', () => {
  const { samples, context } = parseCodex(fixture('codex/rollout-new.jsonl'))
  assert.equal(samples.length, 2)
  // 410 output tokens (reasoning included) from task start to the usage record: the
  // 30 s tool run is outside. The repeated token_count adds nothing.
  assert.deepEqual(
    samples.map((entry) => ({ tokens: entry.tokens, ms: entry.ms, model: entry.model, effort: entry.effort })),
    [
      { tokens: 410, ms: 4100, model: 'gpt-test-1', effort: 'high' },
      { tokens: 150, ms: 3000, model: 'gpt-test-1', effort: 'high' }
    ]
  )
  assert.deepEqual(context, {
    tokens: 100_800,
    model: 'gpt-test-1',
    at: T0 + 38_020,
    window: 400_000,
    effort: 'high',
    windowEstimated: false
  })
})

test('codex: without token_usage_record the last output item ends the response', () => {
  const { samples, context } = parseCodex(fixture('codex/rollout-old.jsonl'))
  // Reasoning is reported apart here, so it is added: 200 + 50. The second response
  // starts at its tool's output, not at the token_count 8 s before it.
  assert.deepEqual(
    samples.map((entry) => ({ tokens: entry.tokens, ms: entry.ms })),
    [
      { tokens: 250, ms: 2000 },
      { tokens: 100, ms: 2000 }
    ]
  )
  assert.deepEqual({ tokens: context.tokens, window: context.window }, { tokens: 5200, window: 200_000 })
})

test('codex: a cut rollout takes its model from the head', () => {
  const lines = fixture('codex/rollout-new.jsonl').split('\n')
  const tail = lines.slice(2).join('\n')
  assert.deepEqual([parseCodex(tail).samples[0].model, parseCodex(tail).samples[0].effort], ['unknown', ''])
  const cut = parseCodex(tail, { model: 'gpt-test-1', effort: 'high' }).samples[0]
  assert.deepEqual([cut.model, cut.effort], ['gpt-test-1', 'high'])
})

// --- pi --------------------------------------------------------------------------

test('pi: session folder name', () => {
  assert.equal(piSessionDir('/work/alpha.x'), '--work-alpha.x--')
  assert.equal(piSessionDir('C:\\work\\alpha'), '--C--work-alpha--')
})

test('pi: durationMs and output, reasoning not added twice', () => {
  const windows = piWindows(JSON.parse(fixture('pi/models.json')))
  const { samples, context, cwd } = parsePi(fixture('pi/session.jsonl'), windows)
  assert.equal(cwd, '/work/alpha')
  assert.deepEqual(
    samples.map((entry) => ({ tokens: entry.tokens, ms: entry.ms, effort: entry.effort, estimated: entry.estimated })),
    [
      { tokens: 200, ms: 4000, effort: 'high', estimated: false },
      { tokens: 300, ms: 2000, effort: 'high', estimated: false },
      { tokens: 0, ms: 100, effort: 'high', estimated: false }
    ]
  )
  // The failed message has no usage, so the one before it is the context.
  assert.deepEqual(context, {
    tokens: 31_000,
    model: 'local-test-1',
    at: T0 + 14_000,
    window: 100_000,
    windowEstimated: false,
    effort: 'high'
  })
  assert.equal(parsePi(fixture('pi/session.jsonl')).context.window, null)
})

// --- OpenCode ------------------------------------------------------------------------

test('opencode: output plus reasoning over created to streamed', () => {
  const { messages } = JSON.parse(fixture('opencode/rows.json'))
  const windows = opencodeWindows(parseJsonc(fixture('opencode/opencode.json')))
  assert.equal(windows.get('ocprov/oc-test-1'), 200_000)
  const row = (message) => ({
    tokens: JSON.stringify(message.data.tokens),
    time: JSON.stringify(message.data.time),
    model: JSON.stringify(message.data.model)
  })
  const first = opencodeMessage(row(messages[1]), windows)
  assert.deepEqual(
    { tokens: first.sample.tokens, ms: first.sample.ms, model: first.sample.model, effort: first.sample.effort },
    { tokens: 200, ms: 4000, model: 'oc-test-1', effort: 'high' }
  )
  assert.deepEqual(first.context, {
    tokens: 20_500,
    model: 'oc-test-1',
    at: T0 + 6000,
    window: 200_000,
    windowEstimated: false,
    effort: 'high'
  })
  // The child session ran with no variant chosen: the log alone names no effort, the
  // config says what such a request is sent with.
  assert.equal(opencodeMessage(row(messages[4]), windows).sample.effort, '')
  const efforts = opencodeEfforts(parseJsonc(fixture('opencode/opencode.json')))
  assert.deepEqual([...efforts], [['ocprov', 'low']])
  assert.equal(opencodeMessage(row(messages[4]), windows, efforts).sample.effort, 'low')
  // A chosen variant is the effort, whatever the config's default.
  assert.equal(opencodeMessage(row(messages[1]), windows, efforts).sample.effort, 'high')
  const streaming = opencodeMessage(row(messages[3]), windows)
  assert.deepEqual(streaming, { sample: null, context: null })
})

test('opencode: where a config can name the effort of a request with no variant', () => {
  const efforts = opencodeEfforts({
    provider: {
      one: { options: { reasoningEffort: 'medium' }, models: { m1: { options: { reasoning_effort: 'high' } }, m2: {} } },
      two: { options: { body: { reasoning_effort: 'low' } } },
      three: { options: { baseURL: 'x' }, models: { m3: { options: { body: { reasoningEffort: 'xhigh' } } } } },
      four: 'not an object'
    }
  })
  assert.deepEqual([...efforts].sort(), [
    ['one', 'medium'],
    ['one/m1', 'high'],
    ['three/m3', 'xhigh'],
    ['two', 'low']
  ])
  // The model's own setting comes before its provider's.
  const row = (provider, id, variant) => ({ tokens: '{"input":1,"output":60}', time: '{"created":1,"streamed":1001}', model: JSON.stringify({ id, providerID: provider, variant }) })
  assert.equal(opencodeMessage(row('one', 'm1', 'default'), new Map(), efforts).sample.effort, 'high')
  assert.equal(opencodeMessage(row('one', 'm2', 'default'), new Map(), efforts).sample.effort, 'medium')
  assert.equal(opencodeMessage(row('one', 'm2', undefined), new Map(), efforts).sample.effort, 'medium')
  assert.equal(opencodeMessage(row('five', 'm9', 'default'), new Map(), efforts).sample.effort, '')
  assert.deepEqual([...opencodeEfforts(null)], [])
})

// --- DSH ---------------------------------------------------------------------------

test('dsh: token fields and compact stream records', () => {
  assert.deepEqual(dshTokens({ input: 1, output: 2, reasoning: 3 }), { input: 1, output: 2, think: 3, cacheRead: 0, cacheWrite: 0 })
  assert.equal(dshTokens({}), null)
  // The shape a real DSH 0.2 log carries: inputTokens is the whole prompt and
  // reasoningTokens is already inside outputTokens.
  assert.deepEqual(dshTokens({ inputTokens: 29_000, outputTokens: 80, totalTokens: 29_080 }), {
    input: 29_000,
    output: 80,
    think: 0,
    cacheRead: 0,
    cacheWrite: 0
  })
  assert.deepEqual(
    dshTokens({ inputTokens: 500, outputTokens: 120, reasoningTokens: 40, cacheReadTokens: 300, cacheWriteTokens: 7 }),
    { input: 500, output: 120, think: 0, cacheRead: 300, cacheWrite: 7 }
  )
  assert.equal(dshTokens({ inputTokens: 0, outputTokens: 0, totalTokens: 0 }), null)
  assert.equal(dshStreamEnd([{ type: 'text-chunks', time0: 100, dt: [10, 20], texts: ['a', 'b', 'c'] }]), 130)
  assert.equal(dshStreamEnd([{ type: 'chunk', time: 50, chunk: {} }, { type: 'chunk', time: 40, chunk: {} }]), 50)
  assert.equal(dshStreamEnd([]), null)
})

test('dsh: request/context to the end of the stream, think added to output', () => {
  const { header, samples, context, model, window } = parseDsh(fixture('dsh/session.jsonl'))
  assert.deepEqual(header, { cwd: '/work/gamma', subagent: false })
  assert.deepEqual(
    samples.map((entry) => ({ tokens: entry.tokens, ms: entry.ms, at: entry.at, model: entry.model, effort: entry.effort })),
    [
      { tokens: 400, ms: 4000, at: T0 + 4100, model: 'dsh-test-1', effort: 'max' },
      { tokens: 200, ms: 2000, at: T0 + 12_100, model: 'dsh-test-1', effort: 'max' }
    ]
  )
  assert.deepEqual(context, {
    tokens: 43_000,
    model: 'dsh-test-1',
    at: T0 + 12_100,
    window: 128_000,
    windowEstimated: false,
    effort: 'max'
  })
  assert.deepEqual({ model, window }, { model: 'dsh-test-1', window: 128_000 })
})

test('dsh: dsh-tui log with *Tokens usage and a /model switch', () => {
  const lines = [
    { type: 'session', version: 4, id: 'tui', createdAt: T0, cwd: '/work/delta', isSeeded: false, delegationDepth: 0 },
    { type: 'model/selection', seq: 1, time: T0, data: { provider: 'p1', model: 'old-model', reasoningEffort: 'low' } },
    { type: 'model/selection', seq: 2, time: T0 + 10, data: { provider: 'p2', model: 'new-model' } },
    { type: 'model/selection', seq: 3, time: T0 + 20, data: { provider: 'p2', model: 'new-model', reasoningEffort: 'high' } },
    { type: 'step/start', seq: 4, time: T0 + 1000, data: { turn: 1, step: 1 } },
    { type: 'request/header', seq: 5, time: T0 + 1010, data: { header: { config: { provider: 'p2', model: 'new-model', reasoningEffort: 'high' } }, reason: 'initial' } },
    { type: 'request/context', seq: 6, time: T0 + 1020, data: { provider: 'p2', model: 'new-model', contextWindow: 200_000 } },
    { type: 'assistant/message', seq: 7, time: T0 + 5020, data: { usage: { inputTokens: 30_000, outputTokens: 4000, totalTokens: 34_000 }, stream: [{ type: 'chunk', time: T0 + 5020, chunk: {} }] } },
    { type: 'step/start', seq: 8, time: T0 + 6000, data: { turn: 1, step: 2 } },
    { type: 'assistant/message', seq: 9, time: T0 + 8000, data: { usage: { inputTokens: 1000, outputTokens: 200, totalTokens: 35_200, cacheReadTokens: 34_000 }, stream: [{ type: 'chunk', time: T0 + 8000, chunk: {} }] } }
  ]
  const { samples, context, model, effort } = parseDsh(lines.map((line) => JSON.stringify(line)).join('\n'))
  assert.deepEqual({ model, effort }, { model: 'new-model', effort: 'high' })
  assert.deepEqual(samples.map((entry) => ({ tokens: entry.tokens, ms: entry.ms, model: entry.model, effort: entry.effort })), [
    { tokens: 4000, ms: 4000, model: 'new-model', effort: 'high' },
    { tokens: 200, ms: 2000, model: 'new-model', effort: 'high' }
  ])
  // Uncached input plus what the cache served: the whole prompt of the last request.
  assert.equal(context.tokens, 35_000)
  assert.equal(context.window, 200_000)
})

// --- the whole run, against a home directory built from the fixtures ---------------

function place(home, relative, source, at) {
  const target = join(home, relative)
  mkdirSync(dirname(target), { recursive: true })
  copyFileSync(join(fixtures, source), target)
  utimesSync(target, at / 1000, at / 1000)
  return target
}

async function buildHome() {
  const home = mkdtempSync(join(tmpdir(), 'agent-meter-home-'))
  const at = T0 + 60_000
  place(home, '.claude/projects/-work-alpha/sess-main.jsonl', 'claude/main.jsonl', at)
  place(home, '.claude/projects/-work-alpha/sess-main/subagents/agent-x.jsonl', 'claude/subagent.jsonl', at)
  place(home, '.claude/projects/-work-beta/sess-wide.jsonl', 'claude/wide.jsonl', at)
  if (process.platform !== 'win32') {
    // An Orca profile whose projects folder is the shared one: must not count twice.
    mkdirSync(join(home, '.config/orca/claude-profiles/p1/home'), { recursive: true })
    symlinkSync(join(home, '.claude/projects'), join(home, '.config/orca/claude-profiles/p1/home/projects'))
  }
  place(home, '.codex/sessions/2026/01/15/rollout-fixture-new.jsonl', 'codex/rollout-new.jsonl', at)
  place(home, '.config/orca/codex-accounts/acc/home/sessions/2026/01/15/rollout-fixture-old.jsonl', 'codex/rollout-old.jsonl', T0 + 700_000)
  // Child threads, both newer than the user's own thread in the same directory: the
  // automatic review, and one that is marked only by its parent and is nearly full.
  place(home, '.config/orca/codex-accounts/acc/home/sessions/2026/01/15/rollout-fixture-sub.jsonl', 'codex/rollout-subagent.jsonl', at + 5000)
  place(home, '.config/orca/codex-accounts/acc/home/sessions/2026/01/15/rollout-fixture-child.jsonl', 'codex/rollout-child.jsonl', at + 6000)
  // The model catalogs: Codex's cache next to the sessions of its home and of an Orca
  // account. Fields other than the id and its name are there to be ignored.
  const catalog = (models) => JSON.stringify({ fetched_at: 'x', client_version: '0', models, secret_field: 'must-not-appear' })
  mkdirSync(join(home, '.codex'), { recursive: true })
  writeFileSync(join(home, '.codex/models_cache.json'), catalog([{ slug: 'gpt-test-1', display_name: 'GPT Test One', description: 'must-not-appear' }, { slug: 'unseen-model', display_name: 'Never Used' }]))
  writeFileSync(join(home, '.config/orca/codex-accounts/acc/home/models_cache.json'), catalog([{ slug: 'gpt-test-2', display_name: 'GPT Test Two' }, { slug: 'gpt-test-1', display_name: 'Shadowed' }]))
  place(home, '.pi/agent/sessions/--work-alpha--/session.jsonl', 'pi/session.jsonl', at)
  place(home, '.pi/agent/models.json', 'pi/models.json', at)
  place(home, '.config/opencode/opencode.json', 'opencode/opencode.json', at)
  if (hasSqlite) {
    const { DatabaseSync } = await import('node:sqlite')
    const rows = JSON.parse(fixture('opencode/rows.json'))
    mkdirSync(join(home, '.local/share/opencode'), { recursive: true })
    const db = new DatabaseSync(join(home, '.local/share/opencode/opencode.db'))
    db.exec(
      'CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, parent_id TEXT, time_updated INTEGER);' +
        'CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT);'
    )
    const session = db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?)')
    for (const row of rows.sessions) session.run(row.id, row.directory, row.parent_id, row.time_updated)
    const message = db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)')
    rows.messages.forEach((row, index) =>
      message.run(`msg_${index}`, row.session_id, row.type, row.seq, row.time_created, JSON.stringify(row.data))
    )
    db.close()
  }
  if (hasZstd) {
    const target = join(home, '.dsh/sessions/-work-gamma/session-fixture/session.v4.jsonl.zstd')
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, zlib.zstdCompressSync(Buffer.from(fixture('dsh/session.jsonl'))))
    utimesSync(target, at / 1000, at / 1000)
  }
  return home
}

const AGENTS = [
  { id: 'c-alpha', type: 'claude', cwd: '/work/alpha', state: 'working', updatedAt: 3 },
  { id: 'c-beta', type: 'claude', cwd: '/work/beta', state: 'done', updatedAt: 2 },
  { id: 'c-none', type: 'claude', cwd: '/work/none', state: 'done', updatedAt: 1 },
  { id: 'x-alpha', type: 'codex', cwd: '/work/alpha', state: 'working', updatedAt: 1 },
  { id: 'p-alpha', type: 'pi', cwd: '/work/alpha', state: 'idle', updatedAt: 1 },
  { id: 'o-alpha', type: 'opencode', cwd: '/work/alpha', state: 'working', updatedAt: 1 },
  // Orca's `dsh-tui` reaches the reader as `dsh`; the worker maps it, the reader takes either.
  { id: 'd-gamma', type: 'dsh-tui', cwd: '/work/gamma', state: 'working', updatedAt: 1 },
  { id: 'ignored', type: 'someone-else', cwd: '/work/alpha', state: 'working', updatedAt: 1 }
]

test('collect: speeds per model and a context per live agent', async () => {
  const home = await buildHome()
  try {
    const now = T0 + 12 * 60_000
    const result = await collect({ period: '15m', agents: AGENTS }, { home, env: {}, now })
    assert.equal(result.ok, true)
    assert.equal(result.truncated, false)
    assert.equal(result.period, '15m')

    // One speed per kind, model and effort.
    const speed = Object.fromEntries(result.models.map((model) => [`${model.agent}/${model.model}/${model.effort}`, model]))
    // main at high: 100, 50, 200. Read once although two roots lead to the folder.
    assert.deepEqual(
      { tokPerSec: speed['claude/claude-test-1/high'].tokPerSec, samples: speed['claude/claude-test-1/high'].samples, estimated: speed['claude/claude-test-1/high'].estimated },
      { tokPerSec: 100, samples: 3, estimated: true }
    )
    // The same model at medium, in the other session, has its own.
    assert.deepEqual(
      { tokPerSec: speed['claude/claude-test-1/medium'].tokPerSec, samples: speed['claude/claude-test-1/medium'].samples },
      { tokPerSec: 100, samples: 1 }
    )
    // No effort in the log: none in the key.
    assert.equal(speed['claude/claude-test-mini/'].tokPerSec, 150)
    assert.deepEqual(
      { tokPerSec: speed['codex/gpt-test-1/high'].tokPerSec, latest: speed['codex/gpt-test-1/high'].latest, samples: speed['codex/gpt-test-1/high'].samples },
      { tokPerSec: 75, latest: 50, samples: 2 }
    )
    // The child thread's response counts for the model and effort it ran.
    assert.deepEqual(
      { tokPerSec: speed['codex/gpt-test-1/low'].tokPerSec, samples: speed['codex/gpt-test-1/low'].samples },
      { tokPerSec: 125, samples: 1 }
    )
    // Codex's automatic review runs under an internal name: no speed is shown for it.
    assert.equal(Object.keys(speed).some((key) => key.includes('codex-auto-review')), false)
    assert.deepEqual(
      Object.keys(speed).filter((key) => key.startsWith('codex/')).sort(),
      ['codex/gpt-test-1/high', 'codex/gpt-test-1/low', 'codex/gpt-test-2/']
    )
    // The rollout without token_usage_record, from the Orca account folder.
    assert.equal(speed['codex/gpt-test-2/'].tokPerSec, 87.5)
    assert.deepEqual(
      { tokPerSec: speed['pi/local-test-1/high'].tokPerSec, samples: speed['pi/local-test-1/high'].samples, estimated: speed['pi/local-test-1/high'].estimated },
      { tokPerSec: 100, samples: 2, estimated: false }
    )

    const agents = Object.fromEntries(result.agents.map((row) => [row.id, row]))
    // 61,515 of a window that another session of the same model proved to be 1M.
    assert.deepEqual(
      { model: agents['c-alpha'].model, effort: agents['c-alpha'].effort, tokens: agents['c-alpha'].contextTokens, window: agents['c-alpha'].contextWindow, estimated: agents['c-alpha'].windowEstimated, state: agents['c-alpha'].state },
      { model: 'claude-test-1', effort: 'high', tokens: 61_515, window: 1_000_000, estimated: true, state: 'working' }
    )
    assert.deepEqual([agents['c-beta'].contextTokens, agents['c-beta'].effort], [250_000, 'medium'])
    assert.deepEqual(
      { model: agents['c-none'].model, effort: agents['c-none'].effort, tokens: agents['c-none'].contextTokens },
      { model: null, effort: '', tokens: null }
    )
    // The child threads are newer, and one is at 98%, but neither is the agent's own
    // thread: the row shows the agent's context, and no row is made for them.
    assert.deepEqual(
      { model: agents['x-alpha'].model, effort: agents['x-alpha'].effort, tokens: agents['x-alpha'].contextTokens, window: agents['x-alpha'].contextWindow },
      { model: 'gpt-test-1', effort: 'high', tokens: 100_800, window: 400_000 }
    )
    assert.deepEqual(
      { tokens: agents['p-alpha'].contextTokens, window: agents['p-alpha'].contextWindow },
      { tokens: 31_000, window: 100_000 }
    )
    assert.equal('ignored' in agents, false)
    assert.equal(result.agents.filter((row) => row.agent === 'codex').length, 1)

    if (hasSqlite) {
      assert.deepEqual(
        { tokPerSec: speed['opencode/oc-test-1/high'].tokPerSec, samples: speed['opencode/oc-test-1/high'].samples },
        { tokPerSec: 100, samples: 2 }
      )
      // The child session's message had no variant: it counts under the config's effort.
      assert.equal(speed['opencode/oc-test-1/low'].tokPerSec, 100)
      assert.equal('opencode/oc-test-1/' in speed, false)
      assert.deepEqual(
        { model: agents['o-alpha'].model, effort: agents['o-alpha'].effort, tokens: agents['o-alpha'].contextTokens, window: agents['o-alpha'].contextWindow },
        { model: 'oc-test-1', effort: 'high', tokens: 21_200, window: 200_000 }
      )
    } else {
      assert.match(result.sources.opencode.error, /node:sqlite/)
      assert.equal(agents['o-alpha'].model, null)
    }
    if (hasZstd) {
      assert.equal(speed['dsh/dsh-test-1/max'].tokPerSec, 100)
      // The row is the listed agent's, paired with the session log of its directory: its
      // state is Orca's, not guessed from the log's age.
      assert.deepEqual(agents['d-gamma'], {
        id: 'd-gamma',
        agent: 'dsh',
        cwd: '/work/gamma',
        state: 'working',
        model: 'dsh-test-1',
        effort: 'max',
        contextTokens: 43_000,
        contextWindow: 128_000,
        windowEstimated: false,
        sessionAt: T0 + 60_000
      })
    }
    // Display names from each agent's own catalog, for the models seen only: Codex from
    // the first catalog that names a slug, pi trimmed as the user wrote it, OpenCode's
    // optional name. Claude and DSH have none, and no other catalog field leaks out.
    assert.deepEqual(result.names.codex, { 'gpt-test-1': 'GPT Test One', 'gpt-test-2': 'GPT Test Two' })
    assert.deepEqual(result.names.pi, { 'local-test-1': 'Fixture Local' })
    if (hasSqlite) assert.deepEqual(result.names.opencode, { 'oc-test-1': 'OC Fixture' })
    assert.equal('claude' in result.names, false)
    assert.equal('dsh' in result.names, false)
    assert.equal(JSON.stringify(result).includes('must-not-appear'), false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('collect: outside the period the speeds go, the context of live agents stays', async () => {
  const home = await buildHome()
  try {
    const result = await collect({ period: '1h', agents: AGENTS }, { home, env: {}, now: T0 + 3 * 60 * 60_000 })
    assert.deepEqual(result.models, [])
    const agents = Object.fromEntries(result.agents.map((row) => [row.id, row]))
    assert.equal(agents['c-alpha'].contextTokens, 61_515)
    assert.equal(agents['x-alpha'].contextTokens, 100_800)
    assert.equal(agents['p-alpha'].contextTokens, 31_000)
    // DSH is paired like the rest: the listed agent keeps its session's figures.
    assert.equal(agents['d-gamma'].contextTokens, 43_000)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('collect: two agents in one directory get the two newest sessions, never the same one', async () => {
  const home = mkdtempSync(join(tmpdir(), 'agent-meter-home-'))
  try {
    const older = fixture('pi/session.jsonl').replaceAll('"totalTokens":31000', '"totalTokens":12000')
    const dir = join(home, '.pi/agent/sessions/--work-alpha--')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'new.jsonl'), fixture('pi/session.jsonl'))
    writeFileSync(join(dir, 'old.jsonl'), older)
    utimesSync(join(dir, 'new.jsonl'), (T0 + 60_000) / 1000, (T0 + 60_000) / 1000)
    utimesSync(join(dir, 'old.jsonl'), (T0 + 30_000) / 1000, (T0 + 30_000) / 1000)
    const agents = [
      { id: 'stale', type: 'pi', cwd: '/work/alpha', state: 'done', updatedAt: 10 },
      { id: 'recent', type: 'pi', cwd: '/work/alpha', state: 'working', updatedAt: 30 },
      { id: 'third', type: 'pi', cwd: '/work/alpha', state: 'done', updatedAt: 5 }
    ]
    const result = await collect({ period: '15m', agents }, { home, env: {}, now: T0 + 2 * 60_000 })
    const rows = Object.fromEntries(result.agents.map((row) => [row.id, row.contextTokens]))
    assert.deepEqual(rows, { recent: 31_000, stale: 12_000, third: null })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('collect: an empty home answers with nothing, not an error', async () => {
  const home = mkdtempSync(join(tmpdir(), 'agent-meter-home-'))
  try {
    const result = await collect({ period: 'nonsense' }, { home, env: {}, now: T0 })
    assert.equal(result.ok, true)
    assert.equal(result.period, '1h')
    assert.deepEqual(result.models, [])
    assert.deepEqual(result.agents, [])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

// --- model catalogs ------------------------------------------------------------------

test('catalog names: Codex slug, pi id and OpenCode id to the name the catalog gives', () => {
  assert.deepEqual(
    [...codexNames({ models: [{ slug: 'a-1', display_name: ' Alpha One ' }, { slug: 'a-1', display_name: 'Again' }, { slug: 'b-2' }, { slug: 'c-3', display_name: '  ' }, { display_name: 'No slug' }, 7, null] })],
    [['a-1', 'Alpha One']]
  )
  assert.deepEqual(
    [...piNames({ providers: { one: { models: [{ id: 'm-1', name: 'M One' }, { id: 'm-2' }] }, two: { models: [{ id: 'm-1', name: 'Other' }, { id: 'm-3', name: ' M Three ' }] }, bad: 3 } })],
    [['m-1', 'M One'], ['m-3', 'M Three']]
  )
  assert.deepEqual(
    [...opencodeNames({ provider: { p: { models: { x: { name: 'X Named' }, y: { limit: { context: 5 } }, z: 'text' } } } })],
    [['x', 'X Named']]
  )
  // A control character is not part of a name; a long one is cut.
  assert.deepEqual([...codexNames({ models: [{ slug: 'a', display_name: 'Line\nBreak' }] })], [['a', 'Line Break']])
  assert.equal([...codexNames({ models: [{ slug: 'a', display_name: 'x'.repeat(500) }] })][0][1].length, 100)
  for (const parse of [codexNames, piNames, opencodeNames]) {
    assert.deepEqual([...parse(null)], [])
    assert.deepEqual([...parse({})], [])
  }
})

test('collect: pi\'s catalog is looked up in PI_CODING_AGENT_DIR; only models seen are named', async () => {
  const home = mkdtempSync(join(tmpdir(), 'agent-meter-home-'))
  try {
    const agentDir = join(home, 'elsewhere')
    mkdirSync(join(agentDir, 'sessions/--work-alpha--'), { recursive: true })
    writeFileSync(join(agentDir, 'sessions/--work-alpha--/session.jsonl'), fixture('pi/session.jsonl'))
    utimesSync(join(agentDir, 'sessions/--work-alpha--/session.jsonl'), (T0 + 60_000) / 1000, (T0 + 60_000) / 1000)
    writeFileSync(
      join(agentDir, 'models.json'),
      JSON.stringify({ providers: { p: { apiKey: 'must-not-appear', models: [{ id: 'local-test-1', name: 'Local One' }, { id: 'unseen', name: 'Unseen' }] } } })
    )
    const result = await collect({ period: '15m', agents: [] }, { home, env: { PI_CODING_AGENT_DIR: agentDir }, now: T0 + 12 * 60_000 })
    assert.deepEqual(result.names, { pi: { 'local-test-1': 'Local One' } })
    assert.equal(JSON.stringify(result).includes('must-not-appear'), false)
    // With no catalog the names are simply absent.
    const bare = await collect({ period: '15m', agents: [] }, { home, env: { PI_CODING_AGENT_DIR: join(home, 'none') }, now: T0 + 12 * 60_000 })
    assert.deepEqual(bare.names, {})
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

// --- DSH is a live agent like the others --------------------------------------------

function placeDsh(home, cwdDir, session, cwd, at) {
  const target = join(home, '.dsh/sessions', cwdDir, session, 'session.v4.jsonl.zstd')
  mkdirSync(dirname(target), { recursive: true })
  const text = fixture('dsh/session.jsonl').replace('"cwd":"/work/gamma"', `"cwd":"${cwd}"`)
  writeFileSync(target, zlib.zstdCompressSync(Buffer.from(text)))
  utimesSync(target, at / 1000, at / 1000)
}

test('dsh: a listed agent gets the newest session of its directory, an unlisted session no row', { skip: !hasZstd }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'agent-meter-home-'))
  try {
    placeDsh(home, '-work-gamma', 'new-session', '/work/gamma', T0 + 60_000)
    placeDsh(home, '-work-gamma', 'old-session', '/work/gamma', T0 + 30_000)
    placeDsh(home, '-work-other', 'other-session', '/work/other', T0 + 50_000)
    const now = T0 + 2 * 60_000
    const listed = [
      { id: 'tab-1:leaf-1', type: 'dsh-tui', cwd: '/work/gamma', state: 'working', updatedAt: 9 },
      { id: 'tab-2:leaf-1', type: 'dsh', cwd: '/work/gamma', state: 'done', updatedAt: 1 },
      { id: 'tab-3:leaf-1', type: 'dsh-tui', cwd: '/work/nowhere', state: 'idle', updatedAt: 1 }
    ]
    const result = await collect({ period: '15m', agents: listed }, { home, env: {}, now })
    const rows = Object.fromEntries(result.agents.map((row) => [row.id, row]))
    // Rows are Orca's agents, none made from a log: /work/other is not listed.
    assert.deepEqual(Object.keys(rows).sort(), ['tab-1:leaf-1', 'tab-2:leaf-1', 'tab-3:leaf-1'])
    assert.equal(rows['tab-1:leaf-1'].sessionAt, T0 + 60_000)
    assert.equal(rows['tab-2:leaf-1'].sessionAt, T0 + 30_000)
    assert.equal(rows['tab-1:leaf-1'].state, 'working')
    assert.deepEqual([rows['tab-3:leaf-1'].model, rows['tab-3:leaf-1'].contextTokens], [null, null])
    assert.equal(result.agents.every((row) => row.agent === 'dsh'), true)

    // With none listed there is no row at all, but every session in the period still
    // counts for the model's speed.
    const none = await collect({ period: '15m', agents: [] }, { home, env: {}, now })
    assert.deepEqual(none.agents, [])
    assert.equal(none.models.find((entry) => entry.agent === 'dsh').samples, 6)

    // A listed agent finds its session beyond the period; one that is not listed does not.
    const later = await collect({ period: '15m', agents: listed }, { home, env: {}, now: T0 + 3 * 60 * 60_000 })
    assert.deepEqual(later.models, [])
    assert.equal(later.agents.find((row) => row.id === 'tab-1:leaf-1').contextTokens, 43_000)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('dsh: skips a zstd file whose decompressed size exceeds the output limit', { skip: !hasZstd }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'agent-meter-home-'))
  try {
    const validAt = T0 + 30_000
    const oversizedAt = T0 + 60_000
    placeDsh(home, '-work-gamma', 'valid-session', '/work/gamma', validAt)

    const oversizedTarget = join(home, '.dsh/sessions/-work-gamma/oversized-session/session.v4.jsonl.zstd')
    mkdirSync(dirname(oversizedTarget), { recursive: true })
    const compressed = zlib.zstdCompressSync(Buffer.alloc(32 * 1024 * 1024 + 1024))
    assert.ok(compressed.length < 32 * 1024 * 1024)
    writeFileSync(oversizedTarget, compressed)
    utimesSync(oversizedTarget, oversizedAt / 1000, oversizedAt / 1000)

    const now = T0 + 2 * 60_000
    const listed = [{ id: 'tab-1:leaf-1', type: 'dsh-tui', cwd: '/work/gamma', state: 'working', updatedAt: 1 }]
    const result = await collect({ period: '15m', agents: listed }, { home, env: {}, now })

    assert.equal(result.ok, true)
    assert.equal(result.sources.dsh.error, undefined)
    assert.equal(result.sources.dsh.files, 1)
    assert.equal(result.agents.find((row) => row.id === 'tab-1:leaf-1').sessionAt, validAt)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
