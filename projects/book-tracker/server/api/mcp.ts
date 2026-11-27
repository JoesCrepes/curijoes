import { createHash, timingSafeEqual } from 'node:crypto'
import type { VercelRequest, VercelResponse } from '@vercel/node'
import { defaultDeps, handleBody } from '../src/mcp/server.js'

/**
 * MCP endpoint (POST /api/mcp): the book tracker as Claude tools.
 * See src/mcp/server.ts for the protocol and tools.
 *
 * Auth: a shared secret in BOOKS_MCP_API_KEY, sent as
 * `Authorization: Bearer <key>` or, for clients that only take a URL, as
 * `?key=<key>`. Without it anyone with the URL could read your shelf and
 * spend your Hardcover rate limit. If the env var isn't set the endpoint
 * refuses everything rather than running open.
 */

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest()
}

function presentedKey(req: VercelRequest): string | null {
  const header = req.headers.authorization
  if (typeof header === 'string' && header.startsWith('Bearer ')) return header.slice('Bearer '.length).trim()
  const q = req.query.key
  return typeof q === 'string' && q ? q : null
}

export function authorized(req: VercelRequest, expected: string | undefined): boolean {
  if (!expected) return false
  const got = presentedKey(req)
  return got !== null && timingSafeEqual(digest(got), digest(expected))
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    // No server-initiated stream and no sessions to end.
    res.setHeader('Allow', 'POST')
    return res.status(405).end()
  }
  if (!process.env.BOOKS_MCP_API_KEY) {
    return res.status(503).json({ error: 'BOOKS_MCP_API_KEY is not set on the server' })
  }
  if (!authorized(req, process.env.BOOKS_MCP_API_KEY)) {
    res.setHeader('WWW-Authenticate', 'Bearer')
    return res.status(401).json({ error: 'missing or wrong key' })
  }

  let body: unknown
  try {
    body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body
  } catch {
    return res.status(200).json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })
  }

  const reply = await handleBody(body, defaultDeps())
  if (reply === null) return res.status(202).end()
  return res.status(200).json(reply)
}
