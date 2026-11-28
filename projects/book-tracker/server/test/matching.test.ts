import { test } from 'node:test'
import assert from 'node:assert/strict'
import { normalizeIsbn, pickMatch, subtitlesAgree, surnameKey, titleKey } from '../src/libby/matching.js'
import { hit, phmEbook, phmSpanishAudio, whalefallAudio } from './fixtures.js'

// The hardcover's ISBN: not one DCPL's ebook record carries, so matches below are by title.
const phm = { title: 'Project Hail Mary', authors: ['Andy Weir'], isbns: ['9780593135204'] }

test('the Spanish audiobook and an unrelated title are not Project Hail Mary', () => {
  const r = pickMatch([phmSpanishAudio, whalefallAudio], phm, 'audiobook')
  assert.equal(r.item, null)
  assert.deepEqual(r.rejected.map((x) => x.reason), ['different title', 'different title'])
})

test('a same-titled record in another language is rejected for its language', () => {
  const spanishSameTitle = { ...phmSpanishAudio, title: 'Project Hail Mary' }
  const r = pickMatch([spanishSameTitle], phm, 'audiobook')
  assert.equal(r.item, null)
  assert.equal(r.rejected[0]?.reason, 'language not accepted (es)')
})

test('the ebook ISBN matches even without a title match', () => {
  const r = pickMatch([{ ...phmEbook, title: 'Projekt Hail Mary' }], { ...phm, isbns: ['0593135210'] }, 'ebook')
  assert.equal(r.matchedBy, 'isbn')
})

test('the English ebook matches by title, author and language', () => {
  const r = pickMatch([phmSpanishAudio, phmEbook], phm, 'ebook')
  assert.equal(r.item?.id, '5665700')
  assert.equal(r.matchedBy, 'title_author')
})

test('an ISBN match counts in any language, and wins the matchedBy label', () => {
  const r = pickMatch([phmSpanishAudio], { ...phm, isbns: ['978-84-18037-12-2'] }, 'audiobook')
  assert.equal(r.item?.id, '6268492')
  assert.equal(r.matchedBy, 'isbn')
})

test('allowing Spanish lets the translation match by title', () => {
  const r = pickMatch([phmSpanishAudio], { title: 'Proyecto Hail Mary', authors: ['Andy Weir'] }, 'audiobook', ['es'])
  assert.equal(r.item?.id, '6268492')
})

test('wrong format is skipped, not matched', () => {
  const r = pickMatch([phmEbook], phm, 'audiobook')
  assert.equal(r.item, null)
})

test('same book, several records: the one you can get soonest wins', () => {
  const waiting = hit({ id: '1', title: 'Dune', creators: [{ name: 'Frank Herbert', role: 'Author' }], isAvailable: false, estimatedWaitDays: 30, ownedCopies: 10 })
  const onShelf = hit({ id: '2', title: 'Dune', creators: [{ name: 'Frank Herbert', role: 'Author' }], isAvailable: true, estimatedWaitDays: 14, ownedCopies: 2 })
  const r = pickMatch([waiting, onShelf], { title: 'Dune', authors: ['Frank Herbert'] }, 'ebook')
  assert.equal(r.item?.id, '2')
  assert.equal(r.alternates.length, 1)
})

test('different author with the same title is rejected', () => {
  const other = hit({ id: '3', title: 'The Hunger', creators: [{ name: 'Alma Katsu', role: 'Author' }] })
  const r = pickMatch([other], { title: 'The Hunger', authors: ['Whitley Strieber'] }, 'ebook')
  assert.equal(r.item, null)
  assert.equal(r.rejected[0]?.reason, 'different author')
})

test('another book in the same series is not a match (Abarat)', () => {
  const firstBook = hit({ id: '7', title: 'Abarat', subtitle: 'The First Book of Hours', creators: [{ name: 'Clive Barker', role: 'Author' }] })
  const r = pickMatch([firstBook], { title: 'Abarat: Absolute Midnight', authors: ['Clive Barker'] }, 'ebook')
  assert.equal(r.item, null)
  assert.equal(r.rejected[0]?.reason, 'different title')
  const same = hit({ id: '8', title: 'Abarat: Absolute Midnight', creators: [{ name: 'Clive Barker', role: 'Author' }] })
  assert.equal(pickMatch([same], { title: 'Abarat: Absolute Midnight', authors: ['Clive Barker'] }, 'ebook').item?.id, '8')
})

test('subtitles only count when both name something specific', () => {
  assert.equal(subtitlesAgree('', 'the first book of hours'), true)
  assert.equal(subtitlesAgree('a novel', 'kingkiller chronicle book 1'), true)
  assert.equal(subtitlesAgree('deluxe edition', 'the first book of hours'), true)
  assert.equal(subtitlesAgree('the expanse book 1', 'expanse series book 1'), true)
  assert.equal(subtitlesAgree('absolute midnight', 'the first book of hours'), false)
})

test('title keys ignore subtitles, articles, accents and punctuation', () => {
  assert.equal(titleKey('The Name of the Wind: Kingkiller Chronicle, Book 1'), 'name of the wind')
  assert.equal(titleKey('Café Society (Unabridged)'), 'cafe society')
  assert.equal(titleKey('Pride & Prejudice'), 'pride and prejudice')
})

test('surnames from either name order', () => {
  assert.equal(surnameKey('Andy Weir'), 'weir')
  assert.equal(surnameKey('Weir, Andy'), 'weir')
  assert.equal(surnameKey('Martin Luther King Jr.'), 'king')
})

test('ISBN-10s compare equal to their ISBN-13', () => {
  assert.equal(normalizeIsbn('0-593-13520-4'), '9780593135204')
  assert.equal(normalizeIsbn('9780593135204'), '9780593135204')
  assert.equal(normalizeIsbn('12345'), null)
})
