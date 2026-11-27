/**
 * MCP over the book tracker, so Claude can check the TBR as tools.
 *
 * Same shape as Courtside's server/mcp.py: the stateless slice of MCP's
 * Streamable HTTP transport. Each POST carries one JSON-RPC message (or a
 * batch) and gets one JSON reply; no sessions, no server-sent events, which
 * fits Vercel functions. Methods: initialize, ping, tools/list, tools/call.
 * Notifications get no reply (the HTTP layer answers 202).
 *
 * Every tool only reads: Hardcover (your Want to Read shelf) and OverDrive's
 * public catalog (availability). Nothing here can place a hold, borrow or
 * change either account.
 *
 * Transport-free on purpose: api/mcp.ts does HTTP and auth, tests call
 * handle() directly.
 */
import { getWantToRead, HardcoverError, type WantToReadBook } from '../hardcover/client.js'
import { LibbyError } from '../libby/client.js'
import type { BookFormat } from '../libby/formats.js'
import { checkBook, checkTbr, type TbrBook } from '../tbr/check.js'

export const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'] as const // newest first

export const INSTRUCTIONS =
  "Tools for one reader's to-read list and their public library on Libby (OverDrive). " +
  'check_want_to_read is the main tool: it reads their Hardcover Want to Read shelf and sorts it into ' +
  'available_now, short_wait, long_wait, not_owned and errors, for ebooks and audiobooks. check_book looks up ' +
  'one title. Everything is read-only: nothing here places holds or borrows. Call a book available only when ' +
  "its status is 'available'; wait_days is OverDrive's estimate and moves daily. A not_owned book may list " +
  'not_matched records (e.g. a translation) that were deliberately not counted as the same book. Availability ' +
  "comes from OverDrive's unofficial catalog API, so if lookups start failing, say so rather than guessing."

export interface Deps {
  getWantToRead: (opts: { max?: number }) => Promise<WantToReadBook[]>
  checkTbr: typeof checkTbr
  checkBook: typeof checkBook
  defaultLibrary: string
}

export function defaultDeps(env: Record<string, string | undefined> = process.env): Deps {
  return { getWantToRead, checkTbr, checkBook, defaultLibrary: env.LIBRARY_KEY || 'dclibrary' }
}

// ---- tools -----------------------------------------------------------------

type Args = Record<string, unknown>

class ToolInputError extends Error {}

function formatsArg(v: unknown): BookFormat[] | undefined {
  if (v === undefined) return undefined
  if (!Array.isArray(v) || v.length === 0 || !v.every((f) => f === 'ebook' || f === 'audiobook')) {
    throw new ToolInputError('formats must be a non-empty list of "ebook" and/or "audiobook"')
  }
  return [...new Set(v)] as BookFormat[]
}

function intArg(v: unknown, name: string, min: number, max: number): number | undefined {
  if (v === undefined) return undefined
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
    throw new ToolInputError(`${name} must be a whole number from ${min} to ${max}`)
  }
  return v
}

function strArg(v: unknown, name: string): string | undefined {
  if (v === undefined) return undefined
  if (typeof v !== 'string' || !v.trim()) throw new ToolInputError(`${name} must be a non-empty string`)
  return v.trim()
}

function libraryArg(v: unknown, deps: Deps): string {
  const key = strArg(v, 'library') ?? deps.defaultLibrary
  if (!/^[a-z0-9-]{2,60}$/i.test(key)) throw new ToolInputError('library must be an OverDrive library key, like "dclibrary"')
  return key
}

function languagesArg(v: unknown): string[] | undefined {
  if (v === undefined) return undefined
  if (!Array.isArray(v) || !v.every((l) => typeof l === 'string' && /^[a-z]{2}$/i.test(l))) {
    throw new ToolInputError('languages must be a list of two-letter codes, like ["en"]')
  }
  return v as string[]
}

function toTbrBook(b: WantToReadBook): TbrBook {
  return { title: b.title, authors: b.authors, isbns: b.isbns, hardcoverId: b.hardcoverId }
}

async function wantToRead(deps: Deps, args: Args) {
  const limit = intArg(args.limit, 'limit', 1, 500) ?? 500
  const books = await deps.getWantToRead({ max: limit })
  return {
    count: books.length,
    books: books.map((b) => ({
      title: b.subtitle ? `${b.title}: ${b.subtitle}` : b.title,
      authors: b.authors,
      hardcover_id: b.hardcoverId,
      date_added: b.dateAdded,
      isbn_count: b.isbns.length,
    })),
  }
}

async function checkWantToRead(deps: Deps, args: Args) {
  const offset = intArg(args.offset, 'offset', 0, 499) ?? 0
  const limit = intArg(args.limit, 'limit', 1, 200) ?? 100
  const all = await deps.getWantToRead({ max: 500 })
  const page = all.slice(offset, offset + limit)
  const report = await deps.checkTbr(page.map(toTbrBook), {
    libraryKey: libraryArg(args.library, deps),
    formats: formatsArg(args.formats),
    shortWaitDays: intArg(args.short_wait_days, 'short_wait_days', 0, 365),
    languages: languagesArg(args.languages),
  })
  return {
    ...report,
    shelf_size: all.length,
    offset,
    books_remaining: Math.max(0, all.length - offset - page.length),
  }
}

async function checkOneBook(deps: Deps, args: Args) {
  const title = strArg(args.title, 'title')
  if (!title) throw new ToolInputError('title is required')
  const author = strArg(args.author, 'author')
  const isbn = strArg(args.isbn, 'isbn')
  return deps.checkBook(
    { title, authors: author ? [author] : [], isbns: isbn ? [isbn] : [] },
    {
      libraryKey: libraryArg(args.library, deps),
      formats: formatsArg(args.formats),
      shortWaitDays: intArg(args.short_wait_days, 'short_wait_days', 0, 365),
      languages: languagesArg(args.languages),
    },
  )
}

const FORMATS = {
  type: 'array',
  items: { type: 'string', enum: ['ebook', 'audiobook'] },
  description: 'Formats to check. Default: both.',
}
const LIBRARY = {
  type: 'string',
  description: 'OverDrive library key (the part before .overdrive.com). Default: the server\'s LIBRARY_KEY, else "dclibrary".',
}
const SHORT_WAIT = {
  type: 'integer',
  minimum: 0,
  maximum: 365,
  default: 21,
  description: 'Waits up to this many days count as short_wait.',
}
const LANGUAGES = {
  type: 'array',
  items: { type: 'string' },
  description: 'Two-letter language codes to accept when matching by title and author. Default ["en"]. ISBN matches count in any language.',
}

interface Tool {
  fn: (deps: Deps, args: Args) => Promise<unknown>
  spec: { title: string; description: string; inputSchema: { type: 'object'; properties: Record<string, unknown>; required?: string[] } }
}

export const TOOLS: Record<string, Tool> = {
  check_want_to_read: {
    fn: checkWantToRead,
    spec: {
      title: 'Check my Want to Read shelf',
      description:
        'Reads the Hardcover Want to Read shelf (newest first) and checks each book at the library as an ebook ' +
        'and audiobook. Returns the books sorted into available_now, short_wait (soonest first), long_wait, ' +
        'not_owned and errors, with copies, holds, wait estimate and a link to each title. Large shelves: use ' +
        'offset and limit to check in pages; books_remaining says how many are left.',
      inputSchema: {
        type: 'object',
        properties: {
          formats: FORMATS,
          library: LIBRARY,
          short_wait_days: SHORT_WAIT,
          languages: LANGUAGES,
          limit: { type: 'integer', minimum: 1, maximum: 200, default: 100, description: 'Books to check in this call.' },
          offset: { type: 'integer', minimum: 0, maximum: 499, default: 0, description: 'Skip this many books (newest first).' },
        },
      },
    },
  },
  check_book: {
    fn: checkOneBook,
    spec: {
      title: 'Check one book',
      description:
        'Looks one book up at the library as an ebook and audiobook. Give the author for a reliable match, and an ' +
        'ISBN if you have one. A record only counts when its ISBN matches, or its title, author and language do.',
      inputSchema: {
        type: 'object',
        required: ['title'],
        properties: {
          title: { type: 'string' },
          author: { type: 'string', description: 'Author name; the surname is what has to match.' },
          isbn: { type: 'string', description: 'Any ISBN-10 or ISBN-13 of the book.' },
          formats: FORMATS,
          library: LIBRARY,
          short_wait_days: SHORT_WAIT,
          languages: LANGUAGES,
        },
      },
    },
  },
  get_want_to_read: {
    fn: wantToRead,
    spec: {
      title: 'List my Want to Read shelf',
      description: 'The Hardcover Want to Read shelf, newest first, without checking the library.',
      inputSchema: {
        type: 'object',
        properties: { limit: { type: 'integer', minimum: 1, maximum: 500, default: 500 } },
      },
    },
  },
}

function toolList() {
  return Object.entries(TOOLS).map(([name, { spec }]) => ({
    name,
    ...spec,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }))
}

// ---- JSON-RPC --------------------------------------------------------------

class RpcError extends Error {
  constructor(
    public readonly code: number,
    message: string,
  ) {
    super(message)
  }
}

type Json = Record<string, unknown>

async function callTool(deps: Deps, params: Json): Promise<Json> {
  const name = params.name
  const args = (params.arguments ?? {}) as Args
  if (typeof name !== 'string' || !(name in TOOLS)) throw new RpcError(-32602, `unknown tool ${JSON.stringify(name)}`)
  if (typeof args !== 'object' || args === null || Array.isArray(args)) throw new RpcError(-32602, 'arguments must be an object')
  const tool = TOOLS[name] as Tool
  const allowed = Object.keys(tool.spec.inputSchema.properties)
  const unknown = Object.keys(args).filter((k) => !allowed.includes(k))
  if (unknown.length > 0) throw new RpcError(-32602, `unknown argument(s) for ${name}: ${unknown.sort().join(', ')}`)
  const missing = (tool.spec.inputSchema.required ?? []).filter((k) => !(k in args))
  if (missing.length > 0) throw new RpcError(-32602, `missing argument(s) for ${name}: ${missing.join(', ')}`)
  try {
    const result = (await tool.fn(deps, args)) as Json
    return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result }
  } catch (err) {
    // Tool failures go back to the model as results it can read and act on.
    if (err instanceof ToolInputError || err instanceof HardcoverError || err instanceof LibbyError) {
      const detail = err instanceof HardcoverError && err.details ? ` (${JSON.stringify(err.details).slice(0, 300)})` : ''
      return { content: [{ type: 'text', text: `${err.message}${detail}` }], isError: true }
    }
    throw err
  }
}

/** Answer one JSON-RPC message; null for a notification. */
export async function handle(msg: unknown, deps: Deps): Promise<Json | null> {
  if (typeof msg !== 'object' || msg === null || Array.isArray(msg)) {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid JSON-RPC request' } }
  }
  const m = msg as Json
  if (m.jsonrpc !== '2.0' || typeof m.method !== 'string') {
    return { jsonrpc: '2.0', id: (m.id as unknown) ?? null, error: { code: -32600, message: 'invalid JSON-RPC request' } }
  }
  if (!('id' in m)) return null // e.g. notifications/initialized: nothing to say
  const params = (m.params ?? {}) as Json
  try {
    let result: Json
    switch (m.method) {
      case 'initialize': {
        const asked = params.protocolVersion
        result = {
          protocolVersion: PROTOCOL_VERSIONS.includes(asked as (typeof PROTOCOL_VERSIONS)[number]) ? asked : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'book-tracker', title: 'Book tracker: TBR at the library', version: '0.1.0' },
          instructions: INSTRUCTIONS,
        }
        break
      }
      case 'ping':
        result = {}
        break
      case 'tools/list':
        result = { tools: toolList() }
        break
      case 'tools/call':
        result = await callTool(deps, params)
        break
      default:
        throw new RpcError(-32601, `method not found: ${m.method}`)
    }
    return { jsonrpc: '2.0', id: m.id, result }
  } catch (err) {
    if (err instanceof RpcError) return { jsonrpc: '2.0', id: m.id, error: { code: err.code, message: err.message } }
    return { jsonrpc: '2.0', id: m.id, error: { code: -32603, message: err instanceof Error ? err.message : 'internal error' } }
  }
}

/** A POST body: one message or a batch. Returns the reply body, or null for 202. */
export async function handleBody(body: unknown, deps: Deps): Promise<unknown> {
  if (Array.isArray(body)) {
    const replies = (await Promise.all(body.map((m) => handle(m, deps)))).filter((r) => r !== null)
    return replies.length > 0 ? replies : null
  }
  return handle(body, deps)
}
