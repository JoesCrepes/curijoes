import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { VercelRequest } from '@vercel/node'
import { authorized } from '../api/mcp.js'
import { HardcoverError } from '../src/hardcover/client.js'
import { defaultDeps, handle, handleBody, libraryKeysFromEnv, type Deps } from '../src/mcp/server.js'
import type { TbrReport } from '../src/tbr/check.js'

const shelf = [
  { hardcoverId: 1, title: 'Project Hail Mary', subtitle: null, authors: ['Andy Weir'], isbns: ['9780593135204'], dateAdded: '2026-11-01' },
  { hardcoverId: 2, title: 'The Martian', subtitle: null, authors: ['Andy Weir'], isbns: [], dateAdded: '2026-10-01' },
]

function deps(over: Partial<Deps> = {}): Deps & { seen: unknown[] } {
  const seen: unknown[] = []
  return {
    seen,
    defaultLibrary: 'dclibrary',
    libbyTools: true,
    getWantToRead: async () => shelf,
    checkTbr: async (books, opts) => {
      seen.push({ books, opts })
      return { library: opts.libraryKeys?.[0], books_checked: books.length, counts: {} } as unknown as TbrReport
    },
    checkBook: async (book, opts) => {
      seen.push({ book, opts })
      return { title: book.title, group: 'not_owned', best_format: null, formats: {}, author: null, hardcover_id: null }
    },
    ...over,
  }
}

const call = (name: string, args: Record<string, unknown> = {}) => ({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name, arguments: args } })

test('initialize names the server and echoes a known protocol version', async () => {
  const r = (await handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }, deps())) as any
  assert.equal(r.result.protocolVersion, '2025-03-26')
  assert.equal(r.result.serverInfo.name, 'book-tracker')
  assert.match(r.result.instructions, /confirm_library_action with that plan only after they say yes/)
  const unknownVersion = (await handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '1999-01-01' } }, deps())) as any
  assert.equal(unknownVersion.result.protocolVersion, '2025-06-18')
})

test('tools/list: five reading tools and one that acts', async () => {
  const r = (await handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, deps())) as any
  const names = r.result.tools.map((t: any) => t.name)
  assert.deepEqual(names, ['check_want_to_read', 'check_book', 'get_want_to_read', 'get_libby_account', 'plan_library_action', 'confirm_library_action'])
  const writers = r.result.tools.filter((t: any) => !t.annotations.readOnlyHint).map((t: any) => t.name)
  assert.deepEqual(writers, ['confirm_library_action'])
  const confirm = r.result.tools.find((t: any) => t.name === 'confirm_library_action')
  assert.equal(confirm.annotations.destructiveHint, true)
  assert.equal(confirm.annotations.idempotentHint, false)
})

function libbyDeps(calls: unknown[][]): NonNullable<Deps['libby']> {
  const card = { cardId: '111', library: { name: 'DC Public Library', preferredKey: 'dclibrary' }, lendingPeriods: { audiobook: { preference: [21, 'days'] as [number, string] } } }
  return {
    account: () => ({
      sync: async () => ({ cards: [card], loans: [], holds: [] }),
      borrow: async (...a) => { calls.push(['borrow', ...a]); return { expireDate: '2026-12-19T15:00:00Z' } },
      returnLoan: async () => {},
      placeHold: async () => ({}),
      cancelHold: async () => {},
    }),
    getMedia: async (_lib, id) => ({
      id, title: 'Magic for Liars', type: { id: 'audiobook' }, firstCreatorName: 'Sarah Gailey',
      isOwned: true, isAvailable: true, ownedCopies: 4, availableCopies: 2,
    }),
    planSecret: () => 'k',
    now: () => 1000,
  }
}

test('plan_library_action then confirm_library_action borrows once', async () => {
  const calls: unknown[][] = []
  const d = deps({ libby: libbyDeps(calls) })
  const planned = (await handle(call('plan_library_action', { action: 'borrow', title_id: 'https://dclibrary.overdrive.com/media/4300829' }), d)) as any
  const plan = planned.result.structuredContent
  assert.equal(plan.summary, 'Borrow the audiobook of "Magic for Liars" by Sarah Gailey from DC Public Library for 21 days.')
  assert.equal(calls.length, 0)
  const done = (await handle(call('confirm_library_action', { plan: plan.plan }), d)) as any
  assert.equal(done.result.isError, undefined)
  assert.deepEqual(calls, [['borrow', '111', '4300829', 'audiobook', 21, false]])
})

test('library actions fail clearly without a Libby link or with a bad plan', async () => {
  const noToken = (await handle(call('get_libby_account'), defaultDeps({ BOOKS_MCP_API_KEY: 'k', LIBBY_ACCOUNT_TOOLS: 'on' }))) as any
  assert.equal(noToken.result.isError, true)
  assert.match(noToken.result.content[0].text, /Libby isn't linked on the server yet\. Run scripts\/libby_setup\.py once/)
  const missing = (await handle(call('plan_library_action', { action: 'borrow', title_id: '4300829' }), deps())) as any
  assert.equal(missing.result.isError, true)
  assert.match(missing.result.content[0].text, /libby_setup\.py/)
  const bad = (await handle(call('confirm_library_action', { plan: 'x.y' }), deps({ libby: libbyDeps([]) }))) as any
  assert.equal(bad.result.isError, true)
  assert.match(bad.result.content[0].text, /changed or didn't come from this server/)
  const badAction = (await handle(call('plan_library_action', { action: 'renew', title_id: '1' }), deps({ libby: libbyDeps([]) }))) as any
  assert.match(badAction.result.content[0].text, /action must be one of borrow, hold, return, cancel_hold/)
})

test('check_want_to_read passes the shelf page and options through', async () => {
  const d = deps()
  const r = (await handle(call('check_want_to_read', { formats: ['audiobook'], short_wait_days: 14, offset: 1, limit: 5 }), d)) as any
  const seen = d.seen[0] as any
  assert.deepEqual(seen.books.map((b: any) => b.title), ['The Martian'])
  assert.deepEqual(seen.opts.formats, ['audiobook'])
  assert.equal(seen.opts.shortWaitDays, 14)
  assert.deepEqual(seen.opts.libraryKeys, ['dclibrary'])
  assert.equal(r.result.structuredContent.shelf_size, 2)
  assert.equal(r.result.structuredContent.books_remaining, 0)
  assert.equal(JSON.parse(r.result.content[0].text).library, 'dclibrary')
})

test('check_book takes title, author and ISBN', async () => {
  const d = deps()
  await handle(call('check_book', { title: 'Dune', author: 'Frank Herbert', isbn: '9780441013593', library: 'arlington' }), d)
  const seen = d.seen[0] as any
  assert.deepEqual(seen.book, { title: 'Dune', authors: ['Frank Herbert'], isbns: ['9780441013593'] })
  assert.deepEqual(seen.opts.libraryKeys, ['arlington'])
})

test('bad arguments are JSON-RPC errors or readable tool errors', async () => {
  const unknownArg = (await handle(call('check_book', { title: 'x', hold: true }), deps())) as any
  assert.equal(unknownArg.error.code, -32602)
  const missing = (await handle(call('check_book', {}), deps())) as any
  assert.match(missing.error.message, /missing argument/)
  const badFormat = (await handle(call('check_book', { title: 'x', formats: ['paperback'] }), deps())) as any
  assert.equal(badFormat.result.isError, true)
  const badLibrary = (await handle(call('check_book', { title: 'x', library: 'evil.com/x' }), deps())) as any
  assert.equal(badLibrary.result.isError, true)
  const unknownTool = (await handle(call('place_hold'), deps())) as any
  assert.equal(unknownTool.error.code, -32602)
})

test('a Hardcover failure comes back as a tool error the model can read', async () => {
  const d = deps({ getWantToRead: async () => { throw new HardcoverError('Hardcover API HTTP 401', { error: 'invalid_token' }) } })
  const r = (await handle(call('get_want_to_read'), d)) as any
  assert.equal(r.result.isError, true)
  assert.match(r.result.content[0].text, /401.*invalid_token/)
})

test('notifications get no reply; batches drop them', async () => {
  assert.equal(await handle({ jsonrpc: '2.0', method: 'notifications/initialized' }, deps()), null)
  const replies = (await handleBody([{ jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', id: 3, method: 'ping' }], deps())) as any[]
  assert.deepEqual(replies, [{ jsonrpc: '2.0', id: 3, result: {} }])
  assert.equal(await handleBody([{ jsonrpc: '2.0', method: 'notifications/initialized' }], deps()), null)
  const bad = (await handle({ id: 4, method: 'ping' }, deps())) as any
  assert.equal(bad.error.code, -32600)
})

test('auth: bearer header or ?key=, constant-time, closed when unset', () => {
  const req = (headers: Record<string, string>, query: Record<string, string> = {}) => ({ headers, query }) as unknown as VercelRequest
  assert.equal(authorized(req({ authorization: 'Bearer s3cret' }), 's3cret'), true)
  assert.equal(authorized(req({}, { key: 's3cret' }), 's3cret'), true)
  assert.equal(authorized(req({ authorization: 'Bearer nope' }), 's3cret'), false)
  assert.equal(authorized(req({}), 's3cret'), false)
  assert.equal(authorized(req({ authorization: 'Bearer anything' }), undefined), false)
})

test('the Libby account tools stay off unless LIBBY_ACCOUNT_TOOLS=on', async () => {
  const d = defaultDeps({ BOOKS_MCP_API_KEY: 'k' })
  const list = (await handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, d)) as any
  assert.deepEqual(list.result.tools.map((t: any) => t.name), ['check_want_to_read', 'check_book', 'get_want_to_read'])
  assert.ok(list.result.tools.every((t: any) => t.annotations.readOnlyHint))
  const init = (await handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, d)) as any
  assert.match(init.result.instructions, /Everything is read-only/)
  assert.doesNotMatch(init.result.instructions, /plan_library_action/)
  const refused = (await handle(call('plan_library_action', { action: 'borrow', title_id: '1' }), d)) as any
  assert.equal(refused.error.code, -32602)
})

test('LIBRARY_KEYS sets the libraries, in order; LIBRARY_KEY still works', () => {
  assert.deepEqual(libraryKeysFromEnv({ LIBRARY_KEYS: 'dclibrary, NYPL lapl,,evil.com/x, nypl' }), ['dclibrary', 'nypl', 'lapl'])
  assert.deepEqual(libraryKeysFromEnv({ LIBRARY_KEY: 'denver' }), ['denver'])
  assert.deepEqual(libraryKeysFromEnv({}), ['dclibrary'])
  const d = defaultDeps({ LIBRARY_KEYS: 'dclibrary,nypl' })
  assert.deepEqual(d.defaultLibraries, ['dclibrary', 'nypl'])
  assert.equal(d.defaultLibrary, 'dclibrary')
})

test('check_want_to_read checks every library by default, in smaller pages', async () => {
  const many = Array.from({ length: 40 }, (_, i) => ({ ...shelf[1]!, hardcoverId: 100 + i, title: `Book ${i}` }))
  const d = deps({ defaultLibraries: ['dclibrary', 'nypl', 'lapl'], getWantToRead: async () => many })
  const r = (await handle(call('check_want_to_read'), d)) as any
  const seen = d.seen[0] as any
  assert.deepEqual(seen.opts.libraryKeys, ['dclibrary', 'nypl', 'lapl'])
  assert.equal(seen.books.length, 30)
  assert.equal(r.result.structuredContent.books_remaining, 10)
  await handle(call('check_book', { title: 'Dune', libraries: ['NYPL', 'lapl'] }), d)
  assert.deepEqual((d.seen[1] as any).opts.libraryKeys, ['nypl', 'lapl'])
  const bad = (await handle(call('check_book', { title: 'Dune', libraries: ['ok', 'evil.com'] }), d)) as any
  assert.equal(bad.result.isError, true)
})
