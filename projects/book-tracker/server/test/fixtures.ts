// Hand-written OverDrive search hits in the shape of a live response from
// thunder.api.overdrive.com/v2/libraries/dclibrary/media (Nov 2026),
// trimmed to the fields the matcher and checker read. Copy counts are
// illustrative, not live.
import type { ThunderMediaItem } from '../src/libby/client.js'

type Partial = Omit<ThunderMediaItem, 'id' | 'title'> & { id: string; title: string; isbn?: string; lang?: string; kind?: 'ebook' | 'audiobook' }

export function hit(p: Partial): ThunderMediaItem {
  const kind = p.kind ?? 'ebook'
  const formatIds = kind === 'audiobook' ? ['audiobook-overdrive', 'audiobook-mp3'] : ['ebook-kindle', 'ebook-overdrive', 'ebook-epub-adobe']
  const { isbn, lang, kind: _k, ...rest } = p
  return {
    type: { id: kind, name: kind === 'audiobook' ? 'Audiobook' : 'eBook' },
    languages: [{ id: lang ?? 'en', name: lang === 'es' ? 'Spanish; Castilian' : 'English' }],
    formats: formatIds.map((id) => ({ id, isbn, identifiers: isbn ? [{ type: 'ISBN', value: isbn }] : [] })),
    isOwned: true,
    isHoldable: true,
    luckyDayAvailableCopies: 0,
    luckyDayOwnedCopies: 0,
    ...rest,
  }
}

export const phmEbook = hit({
  id: '5665700', title: 'Project Hail Mary', isbn: '9780593135211',
  creators: [{ name: 'Andy Weir', role: 'Author' }],
  isAvailable: false, ownedCopies: 65, availableCopies: 0, holdsCount: 610, estimatedWaitDays: 143,
})

// DCPL's only Project Hail Mary audiobook: the Spanish translation.
export const phmSpanishAudio = hit({
  id: '6268492', title: 'Proyecto Hail Mary', isbn: '9788418037122', kind: 'audiobook', lang: 'es',
  creators: [{ name: 'Andy Weir', role: 'Author' }, { name: 'Javier Guerrero Gimeno', role: 'Translator' }, { name: 'Raül Llorens', role: 'Narrator' }],
  isAvailable: false, ownedCopies: 5, availableCopies: 0, holdsCount: 0, estimatedWaitDays: 3,
})

export const whalefallAudio = hit({
  id: '9310752', title: 'Whalefall', subtitle: 'A Novel', isbn: '9781797158525', kind: 'audiobook',
  creators: [{ name: 'Daniel Kraus', role: 'Author' }, { name: 'Kirby Heyborne', role: 'Narrator' }],
  isAvailable: false, ownedCopies: 12, availableCopies: 0, holdsCount: 49, estimatedWaitDays: 59,
})

/** Swap global fetch for a router keyed on URL; returns the calls made. */
export function mockFetch(route: (url: URL, init?: RequestInit) => unknown): { calls: URL[]; restore: () => void } {
  const original = globalThis.fetch
  const calls: URL[] = []
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    calls.push(url)
    const body = route(url, init)
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
  return { calls, restore: () => { globalThis.fetch = original } }
}
