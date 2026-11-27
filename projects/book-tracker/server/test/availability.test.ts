import { test } from 'node:test'
import assert from 'node:assert/strict'
import { checkAvailability, checkFormat } from '../src/libby/availability.js'
import { mockFetch, phmEbook, phmSpanishAudio, whalefallAudio } from './fixtures.js'

const phm = { title: 'Project Hail Mary', authors: ['Andy Weir'], isbns: [] }

test('audiobook: DCPL only has the Spanish edition, so it is not owned', async () => {
  const m = mockFetch(() => ({ items: [phmSpanishAudio, whalefallAudio], totalItems: 2 }))
  try {
    const r = await checkFormat('dclibrary', phm, 'audiobook')
    assert.equal(r.result, null)
    assert.equal(r.searches, 2) // "title author", then the title alone
    assert.equal(r.rejected[0]?.title, 'Proyecto Hail Mary')
    assert.equal(m.calls[0]?.pathname, '/v2/libraries/dclibrary/media')
    assert.equal(m.calls[0]?.searchParams.get('query'), 'Project Hail Mary Andy Weir')
    assert.equal(m.calls[0]?.searchParams.get('format'), 'audiobook-overdrive')
    assert.equal(m.calls[1]?.searchParams.get('query'), 'Project Hail Mary')
  } finally {
    m.restore()
  }
})

test('ebook: the English record, with counts and a link', async () => {
  const m = mockFetch(() => ({ items: [phmEbook] }))
  try {
    const r = await checkFormat('dclibrary', phm, 'ebook')
    assert.equal(r.searches, 1)
    assert.deepEqual(
      { id: r.result?.overdriveTitleId, avail: r.result?.isAvailable, holds: r.result?.holdsCount, wait: r.result?.estimatedWaitDays, url: r.result?.url },
      { id: '5665700', avail: false, holds: 610, wait: 143, url: 'https://dclibrary.overdrive.com/media/5665700' },
    )
  } finally {
    m.restore()
  }
})

test('the old one-book API now returns null instead of the wrong book', async () => {
  const m = mockFetch(() => ({ items: [phmSpanishAudio] }))
  try {
    assert.equal(await checkAvailability('dclibrary', { title: 'Project Hail Mary', author: 'Andy Weir' }, 'audiobook'), null)
  } finally {
    m.restore()
  }
})

test('the dedicated availability endpoint fills in missing counts', async () => {
  const bare = { ...phmEbook, ownedCopies: undefined, availableCopies: undefined }
  const m = mockFetch((url) =>
    url.pathname.endsWith('/availability')
      ? { id: '5665700', isOwned: true, isAvailable: true, ownedCopies: 65, availableCopies: 1, holdsCount: 0, estimatedWaitDays: 0 }
      : { items: [bare] },
  )
  try {
    const r = await checkFormat('dclibrary', phm, 'ebook')
    assert.equal(r.result?.isAvailable, true)
    assert.equal(r.result?.availableCopies, 1)
    assert.equal(m.calls[1]?.pathname, '/v2/libraries/dclibrary/media/5665700/availability')
  } finally {
    m.restore()
  }
})
