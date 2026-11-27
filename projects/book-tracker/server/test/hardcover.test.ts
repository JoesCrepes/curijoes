import { test } from 'node:test'
import assert from 'node:assert/strict'
import { config } from '../src/config.js'
import { getWantToRead } from '../src/hardcover/client.js'

function row(id: number, title: string, isbns: [string | null, string | null][]) {
  return {
    id: id * 10,
    date_added: '2026-11-01',
    book: {
      id, title, subtitle: null,
      contributions: [{ author: { name: 'Andy Weir' } }],
      editions: isbns.map(([isbn_13, isbn_10]) => ({ isbn_13, isbn_10 })),
    },
  }
}

test('reads the Want to Read shelf: user id first, then status 1, paged', async () => {
  config.hardcoverToken = 'test-token'
  const bodies: { query: string; variables?: Record<string, unknown> }[] = []
  const auth: (string | null)[] = []
  const original = globalThis.fetch
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body))
    bodies.push(body)
    auth.push(new Headers(init?.headers).get('authorization'))
    let data: unknown
    if (body.query.includes('query Me')) data = { me: [{ id: 42, username: 'reader' }] }
    else if (body.variables.offset === 0) data = { user_books: Array.from({ length: 100 }, (_, i) => row(i + 1, `Book ${i + 1}`, [['9780593135204', '0593135210'], [null, null]])) }
    else data = { user_books: [row(101, 'Last One', [])] }
    return new Response(JSON.stringify({ data }), { status: 200 })
  }) as typeof fetch
  try {
    const books = await getWantToRead()
    assert.equal(books.length, 101)
    assert.equal(bodies.length, 3) // me, page 1, page 2 (short page stops it)
    assert.deepEqual(bodies[1]?.variables, { userId: 42, statusId: 1, limit: 100, offset: 0 })
    assert.equal(bodies[2]?.variables?.offset, 100)
    assert.deepEqual(books[0]?.isbns, ['9780593135204', '0593135210'])
    assert.deepEqual(books[0]?.authors, ['Andy Weir'])
    assert.equal(auth[0], 'Bearer test-token')
  } finally {
    globalThis.fetch = original
  }
})

test('a GraphQL error comes back as a HardcoverError with the details', async () => {
  config.hardcoverToken = 'Bearer already-prefixed'
  const original = globalThis.fetch
  globalThis.fetch = (async () => new Response(JSON.stringify({ errors: [{ message: 'insufficient_scope' }] }), { status: 200 })) as typeof fetch
  try {
    await assert.rejects(getWantToRead({ userId: 1 }), (e: Error & { details?: unknown }) => {
      assert.equal(e.name, 'HardcoverError')
      assert.deepEqual(e.details, [{ message: 'insufficient_scope' }])
      return true
    })
  } finally {
    globalThis.fetch = original
  }
})
