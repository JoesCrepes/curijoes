import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { VercelRequest } from '@vercel/node'
import { authorized } from '../api/mcp.js'
import { HardcoverError } from '../src/hardcover/client.js'
import { handle, handleBody, type Deps } from '../src/mcp/server.js'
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
    getWantToRead: async () => shelf,
    checkTbr: async (books, opts) => {
      seen.push({ books, opts })
      return { library: opts.libraryKey, books_checked: books.length, counts: {} } as unknown as TbrReport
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
  assert.match(r.result.instructions, /read-only/)
  const unknownVersion = (await handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '1999-01-01' } }, deps())) as any
  assert.equal(unknownVersion.result.protocolVersion, '2025-06-18')
})

test('tools/list: three read-only tools', async () => {
  const r = (await handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, deps())) as any
  assert.deepEqual(r.result.tools.map((t: any) => t.name), ['check_want_to_read', 'check_book', 'get_want_to_read'])
  assert.ok(r.result.tools.every((t: any) => t.annotations.readOnlyHint && !t.annotations.destructiveHint))
})

test('check_want_to_read passes the shelf page and options through', async () => {
  const d = deps()
  const r = (await handle(call('check_want_to_read', { formats: ['audiobook'], short_wait_days: 14, offset: 1, limit: 5 }), d)) as any
  const seen = d.seen[0] as any
  assert.deepEqual(seen.books.map((b: any) => b.title), ['The Martian'])
  assert.deepEqual(seen.opts.formats, ['audiobook'])
  assert.equal(seen.opts.shortWaitDays, 14)
  assert.equal(seen.opts.libraryKey, 'dclibrary')
  assert.equal(r.result.structuredContent.shelf_size, 2)
  assert.equal(r.result.structuredContent.books_remaining, 0)
  assert.equal(JSON.parse(r.result.content[0].text).library, 'dclibrary')
})

test('check_book takes title, author and ISBN', async () => {
  const d = deps()
  await handle(call('check_book', { title: 'Dune', author: 'Frank Herbert', isbn: '9780441013593', library: 'arlington' }), d)
  const seen = d.seen[0] as any
  assert.deepEqual(seen.book, { title: 'Dune', authors: ['Frank Herbert'], isbns: ['9780441013593'] })
  assert.equal(seen.opts.libraryKey, 'arlington')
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
