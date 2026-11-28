import { test } from 'node:test'
import assert from 'node:assert/strict'
import { checkTbr, classify, type FormatStatus } from '../src/tbr/check.js'
import { hit, mockFetch, phmEbook, phmSpanishAudio } from './fixtures.js'

const base: FormatStatus = {
  status: 'wait', title_id: '1', wait_days: null, copies: 1, available_copies: 0, holds: 0, lucky_day_copies: 0,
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
