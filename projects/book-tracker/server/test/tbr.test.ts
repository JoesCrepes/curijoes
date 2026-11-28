import { test } from 'node:test'
import assert from 'node:assert/strict'
import { checkTbr, classify, type FormatStatus } from '../src/tbr/check.js'
import { hit, mockFetch, phmEbook, phmSpanishAudio } from './fixtures.js'

const base: FormatStatus = {
  status: 'wait', library: 'dclibrary', title_id: '1', wait_days: null, copies: 1, available_copies: 0, holds: 0, lucky_day_copies: 0,
  library_title: 'X', language: 'English', matched_by: 'title_author', url: 'u',
}
const book = { title: 'X', authors: ['A'], isbns: [] }

test('grouping uses isAvailable, then the shortest wait across formats', () => {
  assert.equal(classify(book, { ebook: { ...base, status: 'available', wait_days: 0 } }, 21).group, 'available_now')
  const mixed = classify(book, { ebook: { ...base, wait_days: 60 }, audiobook: { ...base, wait_days: 10 } }, 21)
  assert.equal(mixed.group, 'short_wait')
  assert.equal(mixed.best_format, 'audiobook')
  assert.equal(classify(book, { ebook: { ...base, wait_days: 22 } }, 21).group, 'long_wait')
  assert.equal(classify(book, { ebook: { ...base, wait_days: null } }, 21).group, 'long_wait')
  assert.equal(classify(book, { ebook: { ...base, status: 'not_owned' } }, 21).group, 'not_owned')
  assert.equal(classify(book, { ebook: { ...base, status: 'error' }, audiobook: { ...base, status: 'not_owned' } }, 21).group, 'errors')
})

test('a whole list, end to end against a fake library', async () => {
  const martian = hit({ id: '10', title: 'The Martian', creators: [{ name: 'Andy Weir', role: 'Author' }], isAvailable: true, availableCopies: 2, ownedCopies: 20, estimatedWaitDays: 7 })
  const m = mockFetch((url) => {
    const q = url.searchParams.get('query') ?? ''
    const audio = url.searchParams.get('format') === 'audiobook-overdrive'
    if (q.startsWith('Project Hail Mary')) return { items: audio ? [phmSpanishAudio] : [phmEbook] }
    if (q.startsWith('The Martian')) return { items: audio ? [] : [martian] }
    return { items: [] }
  })
  try {
    const report = await checkTbr(
      [
        { title: 'Project Hail Mary', authors: ['Andy Weir'], isbns: [] },
        { title: 'The Martian', authors: ['Andy Weir'], isbns: [] },
        { title: 'A Book Nobody Has', authors: ['Nobody'], isbns: [] },
      ],
      { libraryKey: 'dclibrary', now: () => new Date('2026-11-27T19:00:00Z') },
    )
    assert.deepEqual(report.counts, { available_now: 1, short_wait: 0, long_wait: 1, not_owned: 1, errors: 0 })
    assert.equal(report.available_now[0]?.title, 'The Martian')
    assert.equal(report.long_wait[0]?.formats.ebook?.holds, 610)
    assert.equal(report.long_wait[0]?.formats.audiobook?.status, 'not_owned')
    assert.equal(report.long_wait[0]?.formats.audiobook?.not_matched?.[0]?.title, 'Proyecto Hail Mary')
    assert.equal(report.checked_at, '2026-11-27T19:00:00.000Z')
  } finally {
    m.restore()
  }
})

test('a failing lookup lands in errors instead of not_owned', async () => {
  const original = globalThis.fetch
  globalThis.fetch = (async () => new Response('<html>blocked</html>', { status: 403 })) as typeof fetch
  try {
    const report = await checkTbr([{ title: 'Dune', authors: ['Frank Herbert'], isbns: [] }], { libraryKey: 'dclibrary' })
    assert.equal(report.counts.errors, 1)
    assert.match(report.errors[0]?.formats.ebook?.error ?? '', /Non-JSON response/)
  } finally {
    globalThis.fetch = original
  }
})

test('several libraries: the first that has it now wins, else the shortest wait; a dead library is skipped once', async () => {
  const at = (lib: string, p: Parameters<typeof hit>[0]) => ({ lib, item: hit(p) })
  const catalog = [
    // The Martian ebook: a wait at DC, free at NYPL. LAPL is never asked for it.
    at('dclibrary', { id: '10', title: 'The Martian', creators: [{ name: 'Andy Weir', role: 'Author' }], isAvailable: false, availableCopies: 0, ownedCopies: 5, holdsCount: 30, estimatedWaitDays: 40 }),
    at('nypl', { id: '20', title: 'The Martian', creators: [{ name: 'Andy Weir', role: 'Author' }], isAvailable: true, availableCopies: 1, ownedCopies: 9, holdsCount: 0, estimatedWaitDays: 0 }),
    at('lapl', { id: '30', title: 'The Martian', creators: [{ name: 'Andy Weir', role: 'Author' }], isAvailable: true, availableCopies: 3, ownedCopies: 9, holdsCount: 0, estimatedWaitDays: 0 }),
    // Whalefall ebook: waits everywhere; LAPL's is shortest.
    at('dclibrary', { id: '11', title: 'Whalefall', creators: [{ name: 'Daniel Kraus', role: 'Author' }], isAvailable: false, availableCopies: 0, ownedCopies: 2, holdsCount: 20, estimatedWaitDays: 60 }),
    at('lapl', { id: '31', title: 'Whalefall', creators: [{ name: 'Daniel Kraus', role: 'Author' }], isAvailable: false, availableCopies: 0, ownedCopies: 4, holdsCount: 3, estimatedWaitDays: 9 }),
  ]
  const asked: string[] = []
  const original = globalThis.fetch
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    const lib = /\/libraries\/([^/]+)\//.exec(url.pathname)?.[1] ?? ''
    if (lib === 'gone') return new Response('{"message":"not found"}', { status: 404, headers: { 'content-type': 'application/json' } })
    const q = url.searchParams.get('query') ?? ''
    const audio = url.searchParams.get('format') === 'audiobook-overdrive'
    if (q !== 'the') asked.push(`${lib}:${q.split(' ')[0]}:${audio ? 'a' : 'e'}`)
    const items = audio ? [] : catalog.filter((c) => c.lib === lib && q.startsWith(c.item.title)).map((c) => c.item)
    return new Response(JSON.stringify({ items }), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
  try {
    const report = await checkTbr(
      [
        { title: 'The Martian', authors: ['Andy Weir'], isbns: [] },
        { title: 'Whalefall', authors: ['Daniel Kraus'], isbns: [] },
      ],
      { libraryKeys: ['dclibrary', 'gone', 'nypl', 'lapl'], formats: ['ebook'] },
    )
    assert.deepEqual(report.libraries, ['dclibrary', 'nypl', 'lapl'])
    assert.equal(report.libraries_skipped[0]?.library, 'gone')
    assert.deepEqual(report.counts, { available_now: 1, short_wait: 1, long_wait: 0, not_owned: 0, errors: 0 })
    const martian = report.available_now[0]?.formats.ebook
    assert.equal(martian?.library, 'nypl')
    assert.equal(martian?.title_id, '20')
    assert.deepEqual(martian?.other_libraries?.map((o) => [o.library, o.wait_days]), [['dclibrary', 40]])
    assert.ok(!asked.some((a) => a.startsWith('lapl:The')), 'LAPL should not be asked once NYPL has it now')
    const whale = report.short_wait[0]?.formats.ebook
    assert.equal(whale?.library, 'lapl')
    assert.equal(whale?.wait_days, 9)
    assert.deepEqual(whale?.other_libraries?.map((o) => o.library), ['dclibrary'])
  } finally {
    globalThis.fetch = original
  }
})
