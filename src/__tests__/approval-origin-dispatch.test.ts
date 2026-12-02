// MEGBIZO1202, the dispatch side: which chat may run what.
//
// Every command runs from the OWNER's chat only (dispatchForChat). This pins the single exception
// and, just as importantly, everything the exception does NOT open:
//   - a request the server routed to a chat can be decided FROM that chat, one-tap form only;
//   - every other command from that chat, and every request not routed to it, keeps the old silence;
//   - the inbound-evidence proof still applies, and a lookup that matches nothing never spends it.
import { describe, it, expect, beforeEach, beforeAll, afterAll, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initDatabase, createApproval, getApproval } from '../db.js'
import { registerCommand, clearCommandsForTest } from '../web/commands.js'
import { dispatchForChat } from '../web/routes/commands.js'
import { registerBuiltinCommands } from '../web/builtin-commands.js'

const ident = vi.hoisted(() => ({ current: { chatId: '42', source: 'setting' } as Record<string, unknown> }))
vi.mock('../owner-identity.js', async (orig) => ({ ...(await orig<typeof import('../owner-identity.js')>()), resolveOwnerIdentity: () => ident.current }))

const STATE = mkdtempSync(join(tmpdir(), 'origin-dispatch-'))
const prevStateDir = process.env.TELEGRAM_STATE_DIR
beforeAll(() => { process.env.TELEGRAM_STATE_DIR = STATE })
afterAll(() => {
  if (prevStateDir === undefined) delete process.env.TELEGRAM_STATE_DIR
  else process.env.TELEGRAM_STATE_DIR = prevStateDir
  rmSync(STATE, { recursive: true, force: true })
})

const OWNER = '42'
const COLLEAGUE = '999'
const nowSec = () => Math.floor(Date.now() / 1000)
// The evidence check is the caller's seam here; its own rules are pinned in write-evidence's tests.
const EVIDENCE_OK = () => ({ ok: true as const })
const EVIDENCE_MISSING = () => ({ ok: false as const, reason: 'not-found' as const })

let runs = 0

beforeEach(() => {
  initDatabase(':memory:')
  clearCommandsForTest()
  registerBuiltinCommands()
  runs = 0
  registerCommand({ name: 'proba', kind: 'read', description: 'olvas', run: async (ctx) => { runs++; await ctx.reply('ok') } })
})

function routedRequest(id = 'aa11bb22-cccc'): void {
  createApproval({
    id, agent_id: 'kopy', category: 'email_send',
    action_description: 'Ajánlat az ügyfélnek',
    timeout_at: nowSec() + 1200,
    origin_chat_id: COLLEAGUE, origin_message_id: '42',
  })
}

describe('the person whose instruction it was can decide, from their own chat', () => {
  it('a one-tap approve from the routed chat decides the request', async () => {
    routedRequest()

    const r = await dispatchForChat('/approve_aa11bb', COLLEAGUE, OWNER, Date.now(), true, false, false, '7', EVIDENCE_OK)

    expect(r.handled).toBe(true)
    expect(r.outcome).toBe('ran')
    expect(r.replies.join('\n')).toContain('JÓVÁHAGYVA')
    expect(getApproval('aa11bb22-cccc')?.status).toBe('approved')
  })

  it('a one-tap reject works the same way, and records the deciding chat', async () => {
    routedRequest()

    await dispatchForChat('/reject_aa11bb', COLLEAGUE, OWNER, Date.now(), true, false, false, '7', EVIDENCE_OK)

    const row = getApproval('aa11bb22-cccc')!
    expect(row.status).toBe('rejected')
    expect(row.resolved_by).toBe(`origin:${COLLEAGUE}`)
  })

  it('still needs the inbound evidence: without it nothing is decided', async () => {
    routedRequest()

    const r = await dispatchForChat('/approve_aa11bb', COLLEAGUE, OWNER, Date.now(), true, false, false, '7', EVIDENCE_MISSING)

    expect(r.outcome).toBe('write-evidence-refused')
    expect(getApproval('aa11bb22-cccc')?.status).toBe('pending')
  })

  it('a forwarded message decides nothing', async () => {
    routedRequest()

    const r = await dispatchForChat('/approve_aa11bb', COLLEAGUE, OWNER, Date.now(), true, false, true, '7', EVIDENCE_OK)

    expect(r.outcome).toBe('forwarded-refused')
    expect(getApproval('aa11bb22-cccc')?.status).toBe('pending')
  })

  it('a sub-agent session decides nothing, just as it runs no owner write', async () => {
    routedRequest()

    const r = await dispatchForChat('/approve_aa11bb', COLLEAGUE, OWNER, Date.now(), false, false, false, '7', EVIDENCE_OK)

    expect(r.outcome).toBe('sub-agent-write-refused')
    expect(getApproval('aa11bb22-cccc')?.status).toBe('pending')
  })

  it('the deferred first pass decides nothing and spends no evidence', async () => {
    routedRequest()
    let spent = 0

    const r = await dispatchForChat('/approve_aa11bb', COLLEAGUE, OWNER, Date.now(), true, true, false, '7', () => { spent++; return { ok: true } })

    expect(r.outcome).toBe('deferred')
    expect(spent).toBe(0)
    expect(getApproval('aa11bb22-cccc')?.status).toBe('pending')
  })
})

describe('what the exception does NOT open', () => {
  it('another request, not routed to this chat, keeps the old silence', async () => {
    createApproval({ id: 'dd44ee55-ffff', agent_id: 'mike', category: 'email_send', action_description: 'A gazda sajat kerese', timeout_at: nowSec() + 1200 })

    const r = await dispatchForChat('/approve_dd44ee', COLLEAGUE, OWNER, Date.now(), true, false, false, '7', EVIDENCE_OK)

    expect(r).toEqual({ handled: false, outcome: 'not-owner', replies: [] })
    expect(getApproval('dd44ee55-ffff')?.status).toBe('pending')
  })

  it('a request routed to SOMEONE ELSE is not decidable from this chat', async () => {
    createApproval({ id: 'aa11bb22-cccc', agent_id: 'kopy', category: 'email_send', action_description: 'Masikhoz iranyitva', timeout_at: nowSec() + 1200, origin_chat_id: '777' })

    const r = await dispatchForChat('/approve_aa11bb', COLLEAGUE, OWNER, Date.now(), true, false, false, '7', EVIDENCE_OK)

    expect(r.outcome).toBe('not-owner')
    expect(getApproval('aa11bb22-cccc')?.status).toBe('pending')
  })

  it('the typed form stays shut from a non-owner chat, even with a routed request waiting', async () => {
    routedRequest()

    const r = await dispatchForChat('/approvals 1 approve aa11', COLLEAGUE, OWNER, Date.now(), true, false, false, '7', EVIDENCE_OK)

    expect(r.outcome).toBe('not-owner')
    expect(getApproval('aa11bb22-cccc')?.status).toBe('pending')
  })

  it('a bare /approvals listing stays shut: the pending list is the owner\'s view', async () => {
    routedRequest()

    expect((await dispatchForChat('/approvals', COLLEAGUE, OWNER, Date.now(), true, false, false, '7', EVIDENCE_OK)).outcome).toBe('not-owner')
  })

  it('every other command from that chat stays shut, reads included', async () => {
    routedRequest()

    expect((await dispatchForChat('/proba', COLLEAGUE, OWNER, Date.now(), true, false, false, '7', EVIDENCE_OK)).outcome).toBe('not-owner')
    expect((await dispatchForChat('/status', COLLEAGUE, OWNER, Date.now(), true, false, false, '7', EVIDENCE_OK)).handled).toBe(false)
    expect(runs).toBe(0)
  })

  it('a lookup that matches nothing spends no evidence', async () => {
    let spent = 0

    await dispatchForChat('/approve_99zz99', COLLEAGUE, OWNER, Date.now(), true, false, false, '7', () => { spent++; return { ok: true } })

    expect(spent).toBe(0)
  })
})

describe('the owner\'s own path is untouched', () => {
  it('the owner still decides their own queue from their own chat', async () => {
    createApproval({ id: 'dd44ee55-ffff', agent_id: 'mike', category: 'email_send', action_description: 'Sajat keres', timeout_at: nowSec() + 1200 })

    const r = await dispatchForChat('/approve_dd44ee', OWNER, OWNER, Date.now(), true, false, false, '7', EVIDENCE_OK)

    expect(r.outcome).toBe('ran')
    expect(getApproval('dd44ee55-ffff')?.status).toBe('approved')
  })

  it('the owner can also decide a request that was routed away, from their own chat', async () => {
    routedRequest()

    const r = await dispatchForChat('/approve_aa11bb', OWNER, OWNER, Date.now(), true, false, false, '7', EVIDENCE_OK)

    expect(r.outcome).toBe('ran')
    expect(getApproval('aa11bb22-cccc')?.status).toBe('approved')
  })
})
