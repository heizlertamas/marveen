// MEGBIZO1202, the filing side: who decides WHERE a request is asked.
//
// The asking agent names an inbound MESSAGE, never a chat. The chat is read out of the channel
// plugin's own inbound-evidence log, the one file only a real channel update reaches, and it must
// also be on the channel's DM allowlist. The point of these tests is the negative space: an agent
// that sends a chat id outright changes nothing, and an id that resolves to nothing is not an error
// but a fall back to the old owner route -- the path that holds letters back must not break over a
// routing nicety.
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

vi.mock('../config.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../config.js')>()
  return { ...real, MAIN_AGENT_ID: 'mike', TELEGRAM_BOT_TOKEN: 'test-token', CHANNEL_PROVIDER: 'telegram' }
})
vi.mock('../owner-chat.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../owner-chat.js')>()
  return { ...real, resolveOwnerChatId: () => '42', ownerAlertChatOverride: () => null }
})
vi.mock('../web/telegram.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../web/telegram.js')>()
  return { ...real, sendTelegramMessage: async () => 4242 }
})

import { initDatabase, getApproval } from '../db.js'
import { tryHandleApprovals } from '../web/routes/approvals.js'
import type { RouteContext } from '../web/routes/types.js'

const STATE = mkdtempSync(join(tmpdir(), 'origin-post-'))
const prevStateDir = process.env.TELEGRAM_STATE_DIR
process.env.TELEGRAM_STATE_DIR = STATE
afterAll(() => {
  if (prevStateDir === undefined) delete process.env.TELEGRAM_STATE_DIR
  else process.env.TELEGRAM_STATE_DIR = prevStateDir
  rmSync(STATE, { recursive: true, force: true })
})

const COLLEAGUE = '999'
const STRANGER = '31337'

/** The plugin's inbound log and the channel's DM allowlist, as this install would hold them. */
function install(opts: { logged: Array<[string, string]>; allowFrom: string[] }): void {
  const now = Date.now()
  writeFileSync(join(STATE, 'inbound-evidence.jsonl'),
    opts.logged.map(([chat, msg]) => JSON.stringify({ chat_id: chat, message_id: msg, text: 'ird meg a level', at: now })).join('\n') + '\n')
  writeFileSync(join(STATE, 'access.json'), JSON.stringify({ allowFrom: opts.allowFrom }))
}

function fakeReq(body: unknown): { ctx: RouteContext; out: { status: number; body: any } } {
  const out: { status: number; body: any } = { status: 0, body: null }
  const res: any = {
    writeHead(status: number) { out.status = status; return res },
    end(chunk?: string) { if (chunk) out.body = JSON.parse(chunk) },
  }
  const url = new URL('http://localhost:3420/api/approvals')
  const bodyStr = JSON.stringify(body)
  const req: any = {
    on(event: string, cb: (chunk?: Buffer) => void) {
      if (event === 'data') cb(Buffer.from(bodyStr))
      if (event === 'end') cb()
    },
  }
  // The asking agent's lane: the shared dashboard token, not an owner session.
  return { ctx: { req, res, path: url.pathname, method: 'POST', url, auth: { kind: 'token' } } as RouteContext, out }
}

async function post(body: Record<string, unknown>) {
  const { ctx, out } = fakeReq({ agent_id: 'kopy', category: 'email_send', action_description: 'Ajánlat az ügyfélnek', ...body })
  expect(await tryHandleApprovals(ctx)).toBe(true)
  await new Promise(r => setImmediate(r))
  return out
}

beforeEach(() => {
  initDatabase(':memory:')
  install({ logged: [[COLLEAGUE, '42'], [STRANGER, '77']], allowFrom: ['42', COLLEAGUE] })
})

describe('resolving the origin of a request', () => {
  it('a logged message from an allowed chat routes the request to that chat', async () => {
    const out = await post({ origin_message_id: 42 })

    expect(out.status).toBe(201)
    expect(getApproval(out.body.id)?.origin_chat_id).toBe(COLLEAGUE)
    expect(getApproval(out.body.id)?.origin_message_id).toBe('42')
  })

  it('a message the plugin never logged routes nothing, and is NOT an error', async () => {
    const out = await post({ origin_message_id: 4242 })

    expect(out.status).toBe(201)
    expect(getApproval(out.body.id)?.origin_chat_id).toBeNull()
    expect(getApproval(out.body.id)?.origin_message_id).toBeNull()
  })

  it('a logged message from a chat NOT on the DM allowlist routes nothing', async () => {
    const out = await post({ origin_message_id: 77 })

    expect(out.status).toBe(201)
    expect(getApproval(out.body.id)?.origin_chat_id).toBeNull()
  })

  it('no origin_message_id at all: the request behaves exactly as it always did', async () => {
    const out = await post({})

    expect(out.status).toBe(201)
    expect(getApproval(out.body.id)?.origin_chat_id).toBeNull()
  })
})

describe('what the asking agent cannot do', () => {
  it('sending origin_chat_id outright changes nothing: the server takes no chat from the agent', async () => {
    const out = await post({ origin_chat_id: STRANGER })

    expect(out.status).toBe(201)
    expect(getApproval(out.body.id)?.origin_chat_id).toBeNull()
  })

  it('a chat id sent ALONGSIDE a valid message id is still ignored; the log decides', async () => {
    const out = await post({ origin_message_id: 42, origin_chat_id: STRANGER })

    expect(out.status).toBe(201)
    expect(getApproval(out.body.id)?.origin_chat_id).toBe(COLLEAGUE)
  })

  it('a malformed origin_message_id is refused loudly, not stored as a half-truth', async () => {
    for (const bad of [0, -3, 1.5, 'a'.repeat(65), 'rossz alak', {}, []]) {
      const out = await post({ origin_message_id: bad })
      expect(out.status).toBe(400)
      expect(String(out.body.error)).toContain('origin_message_id')
    }
  })
})
