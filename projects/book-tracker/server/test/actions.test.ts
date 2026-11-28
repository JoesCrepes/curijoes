import { test } from 'node:test'
import assert from 'node:assert/strict'
import { libbyAccount, pickCard, lendingDays, type Account, type LibbyCard, type LibbySync } from '../src/libby/account.js'
import { confirmAction, planAction, PlanRefused, PLAN_TTL_MS, readPlan, signPlan, type ActionDeps } from '../src/libby/actions.js'
import type { ThunderMediaItem } from '../src/libby/client.js'
import { LibbyError } from '../src/libby/client.js'
import { hit } from './fixtures.js'

const card: LibbyCard = {
  cardId: '111',
  cardName: 'DCPL',
  library: { websiteId: 74, name: 'DC Public Library', preferredKey: 'dclibrary' },
  lendingPeriods: { book: { preference: [14, 'days'], options: [[7, 'days'], [14, 'days'], [21, 'days']] }, audiobook: { options: [[7, 'days'], [21, 'days']] } },
  limits: { loan: 10, hold: 15 },
}

const magic = hit({
  id: '4300829', title: 'Magic for Liars', kind: 'audiobook', creators: [{ name: 'Sarah Gailey', role: 'Author' }],
  isAvailable: true, ownedCopies: 4, availableCopies: 2, holdsCount: 0, estimatedWaitDays: 0,
})
const busy = hit({
  id: '5665700', title: 'Project Hail Mary', creators: [{ name: 'Andy Weir', role: 'Author' }],
  isAvailable: false, ownedCopies: 65, availableCopies: 0, holdsCount: 610, estimatedWaitDays: 143,
})

interface Fake extends Account { calls: unknown[][] }

function fakeAccount(synced: Partial<LibbySync> = {}): Fake {
  const calls: unknown[][] = []
  const s: LibbySync = { cards: [card], loans: [], holds: [], ...synced }
  return {
    calls,
    sync: async () => s,
    borrow: async (...a) => { calls.push(['borrow', ...a]); return { expireDate: '2026-12-19T15:00:00Z' } },
    returnLoan: async (...a) => { calls.push(['return', ...a]) },
    placeHold: async (...a) => { calls.push(['hold', ...a]); return { holdListPosition: 611 } },
    cancelHold: async (...a) => { calls.push(['cancel_hold', ...a]) },
  }
}

function deps(account: Fake, media: ThunderMediaItem[] = [magic, busy], now = 1_000_000): ActionDeps & { clock: { t: number } } {
  const clock = { t: now }
  return {
    clock,
    account: () => account,
    getMedia: async (_lib, id) => {
      const m = media.find((x) => x.id === id)
      if (!m) throw new LibbyError('not found', 404)
      return m
    },
    planSecret: () => 'test-key',
    now: () => clock.t,
  }
}

test('plan a borrow, then confirm it: borrows once with the planned period', async () => {
  const acct = fakeAccount()
  const d = deps(acct)
  const p = await planAction(d, { action: 'borrow', titleId: '4300829', libraryKey: 'dclibrary' })
  assert.equal(p.summary, 'Borrow the audiobook of "Magic for Liars" by Sarah Gailey from DC Public Library for 21 days.')
  assert.equal(acct.calls.length, 0, 'planning changes nothing')
  const done = await confirmAction(d, p.plan)
  assert.deepEqual(acct.calls, [['borrow', '111', '4300829', 'audiobook', 21, false]])
  assert.equal(done.due, '2026-12-19T15:00:00Z')
  assert.match(done.summary, /^Borrowed the audiobook of "Magic for Liars"/)
})

test('ebooks use the card\'s preferred period', () => {
  assert.equal(lendingDays(card, 'ebook'), 14)
  assert.equal(lendingDays(card, 'audiobook'), 21)
  assert.equal(lendingDays({ cardId: 'x' }, 'ebook'), 21)
})

test('a borrow with no free copy is refused and points to a hold', async () => {
  await assert.rejects(planAction(deps(fakeAccount()), { action: 'borrow', titleId: '5665700', libraryKey: 'dclibrary' }), (e) =>
    e instanceof PlanRefused && /isn't available now \(610 holds, about 143 days\)\. Plan a hold instead\./.test(e.message))
})

test('only Lucky Day copies free: the borrow is a Lucky Day loan', async () => {
  const lucky = { ...busy, luckyDayAvailableCopies: 1 }
  const acct = fakeAccount()
  const d = deps(acct, [lucky])
  const p = await planAction(d, { action: 'borrow', titleId: '5665700', libraryKey: 'dclibrary' })
  assert.match(p.summary, /Lucky Day copy/)
  await confirmAction(d, p.plan)
  assert.equal(acct.calls[0]?.[5], true)
})

test('plan a hold, then confirm it', async () => {
  const acct = fakeAccount()
  const d = deps(acct)
  const p = await planAction(d, { action: 'hold', titleId: '5665700', libraryKey: 'dclibrary' })
  assert.equal(p.summary, 'Place a hold on the ebook of "Project Hail Mary" by Andy Weir at DC Public Library (610 holds on 65 copies, about 143 days).')
  const done = await confirmAction(d, p.plan)
  assert.deepEqual(acct.calls, [['hold', '111', '5665700']])
  assert.equal(done.place_in_line, 611)
})

test('a hold on a free title, or a second hold, is refused', async () => {
  await assert.rejects(planAction(deps(fakeAccount()), { action: 'hold', titleId: '4300829', libraryKey: 'dclibrary' }), /Plan a borrow instead/)
  const held = fakeAccount({ holds: [{ id: '5665700', cardId: '111', title: 'Project Hail Mary', holdListPosition: 4 }] })
  await assert.rejects(planAction(deps(held), { action: 'hold', titleId: '5665700', libraryKey: 'dclibrary' }), /already have a hold.*number 4 in line/)
})

test('a ready hold can be borrowed even when the catalog shows no free copy', async () => {
  const ready = fakeAccount({ holds: [{ id: '5665700', cardId: '111', title: 'Project Hail Mary', isAvailable: true, type: { id: 'ebook' } }] })
  const p = await planAction(deps(ready), { action: 'borrow', titleId: '5665700', libraryKey: 'dclibrary' })
  assert.equal(p.details.from_your_hold, true)
})

test('return and cancel_hold need the loan or hold to exist', async () => {
  const acct = fakeAccount({
    loans: [{ id: '4300829', cardId: '111', title: 'Magic for Liars', firstCreatorName: 'Sarah Gailey', type: { id: 'audiobook' }, expireDate: '2026-12-19T15:00:00Z' }],
    holds: [{ id: '5665700', cardId: '111', title: 'Project Hail Mary', type: { id: 'ebook' }, holdListPosition: 12 }],
  })
  const d = deps(acct)
  const r = await planAction(d, { action: 'return', titleId: '4300829', libraryKey: 'dclibrary' })
  assert.equal(r.summary, 'Return the audiobook of "Magic for Liars" by Sarah Gailey to DC Public Library now, due 2026-12-19. You lose access right away.')
  const c = await planAction(d, { action: 'cancel_hold', titleId: '5665700', libraryKey: 'dclibrary' })
  assert.match(c.summary, /you're number 12 in line\)\. You lose your place\./)
  await confirmAction(d, r.plan)
  await confirmAction(d, c.plan)
  assert.deepEqual(acct.calls, [['return', '111', '4300829'], ['cancel_hold', '111', '5665700']])
  await assert.rejects(planAction(d, { action: 'return', titleId: '999', libraryKey: 'dclibrary' }), /isn't on loan/)
  await assert.rejects(planAction(d, { action: 'borrow', titleId: '4300829', libraryKey: 'dclibrary' }), /already have the audiobook .* on loan, due 2026-12-19/)
})

test('a changed or expired plan is refused and nothing happens', async () => {
  const acct = fakeAccount()
  const d = deps(acct)
  const p = await planAction(d, { action: 'borrow', titleId: '4300829', libraryKey: 'dclibrary' })
  const [payload, sig] = p.plan.split('.')
  const edited = JSON.parse(Buffer.from(payload!, 'base64url').toString())
  edited.title_id = '5665700'
  const forged = `${Buffer.from(JSON.stringify(edited)).toString('base64url')}.${sig}`
  await assert.rejects(confirmAction(d, forged), /changed or didn't come from this server/)
  await assert.rejects(confirmAction({ ...d, planSecret: () => 'other-key' }, p.plan), /changed or didn't come from this server/)
  await assert.rejects(confirmAction(d, 'not-a-plan'), /isn't a plan/)
  d.clock.t += PLAN_TTL_MS + 1
  await assert.rejects(confirmAction(d, p.plan), /expired/)
  assert.equal(acct.calls.length, 0)
})

test('plans round-trip through signing', () => {
  const plan = { v: 1 as const, action: 'hold' as const, library: 'dclibrary', card_id: '1', title_id: '2', format: 'ebook' as const, title: 'T', author: null, exp: 10 }
  assert.deepEqual(readPlan(signPlan(plan, 'k'), 'k', 5), plan)
})

test('title ids must be OverDrive numbers', async () => {
  await assert.rejects(planAction(deps(fakeAccount()), { action: 'borrow', titleId: '../chip', libraryKey: 'dclibrary' }), /title_id must be/)
})

test('pickCard: the library\'s card, else the only card', () => {
  const other: LibbyCard = { cardId: '222', library: { name: 'Fairfax', preferredKey: 'fairfax' } }
  assert.equal(pickCard([other, card], 'DCLibrary').cardId, '111')
  assert.equal(pickCard([card], 'somewhere').cardId, '111')
  assert.throws(() => pickCard([other, card], 'arlington'), /Linked libraries: fairfax, dclibrary/)
  assert.throws(() => pickCard([], 'dclibrary'), /No library card/)
})

// ---- the real client's requests ---------------------------------------------

function stubFetch(status = 200, body: unknown = {}) {
  const original = globalThis.fetch
  const calls: { url: string; method: string; auth: string | null; body: unknown }[] = []
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const h = new Headers(init?.headers)
    calls.push({ url: String(input), method: init?.method ?? 'GET', auth: h.get('authorization'), body: init?.body ? JSON.parse(String(init.body)) : undefined })
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
  return { calls, restore: () => { globalThis.fetch = original } }
}

test('the Libby client sends the same requests as the calibre plugin', async () => {
  const f = stubFetch()
  try {
    const a = libbyAccount('tok')
    await a.sync()
    await a.borrow('111', '4300829', 'audiobook', 21)
    await a.borrow('111', '5665700', 'ebook', 14, true)
    await a.returnLoan('111', '4300829')
    await a.placeHold('111', '5665700')
    await a.cancelHold('111', '5665700')
  } finally { f.restore() }
  const base = 'https://sentry-read.svc.overdrive.com'
  assert.deepEqual(f.calls.map((c) => `${c.method} ${c.url.replace(base, '')}`), [
    'GET /chip/sync',
    'POST /card/111/loan/4300829',
    'POST /card/111/loan/5665700',
    'DELETE /card/111/loan/4300829',
    'POST /card/111/hold/5665700',
    'DELETE /card/111/hold/5665700',
  ])
  assert.ok(f.calls.every((c) => c.auth === 'Bearer tok'))
  assert.deepEqual(f.calls[1]?.body, { period: 21, units: 'days', lucky_day: null, title_format: 'audiobook' })
  assert.deepEqual(f.calls[2]?.body, { period: 14, units: 'days', lucky_day: 1, title_format: 'ebook' })
  assert.deepEqual(f.calls[4]?.body, { days_to_suspend: 0, email_address: '' })
})

test('a refused sign-in says how to fix it', async () => {
  const f = stubFetch(401, { result: 'unauthorized' })
  try {
    await assert.rejects(libbyAccount('old').sync(), (e) => e instanceof LibbyError && e.status === 401 && /libby_setup\.py/.test(e.message))
  } finally { f.restore() }
})
