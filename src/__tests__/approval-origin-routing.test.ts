// MEGBIZO1202: a request goes back to the person whose instruction set it off.
//
// Why it exists: a request only ever named the asking AGENT, so the ask went to the single
// configured owner chat even on an install serving several people. Measured 2026-12-02 on the
// Profil-Copy install: the machine's owner was asked to approve a letter written on a colleague's
// instruction, and the colleague never saw the question.
//
// What these tests pin, in the order the trust is built:
//   1. the chat is resolved from the channel plugin's OWN inbound log, never from the agent's word,
//      and a stale log line cannot steer today's question;
//   2. the resolved chat must be on the channel's DM allowlist;
//   3. only a request routed to THIS chat can be decided from it, and only the one-tap form;
//   4. the owner's own path is untouched, and every other command from a stranger's chat stays shut.
import { describe, it, expect, beforeEach } from 'vitest'
import { initDatabase, createApproval, getApproval } from '../db.js'
import { findEvidenceChatId, EVIDENCE_WINDOW_MS } from '../web/write-evidence.js'
import { channelDmAllowlist } from '../owner-chat.js'
import { routedApprovalMatch, routedApprovalDecisionText } from '../web/builtin-commands.js'
import { parseRoutedDecision } from '../web/routes/commands.js'
import { parseCommand } from '../web/commands.js'

beforeEach(() => {
  initDatabase(':memory:')
})

const nowSec = () => Math.floor(Date.now() / 1000)
const line = (chat: string, msg: string, at: number) => JSON.stringify({ chat_id: chat, message_id: msg, text: 'ird meg a level', at })

describe('1. the origin chat comes from the plugin log', () => {
  it('resolves the chat of a logged message, without being told which chat to look in', () => {
    const now = Date.now()
    const lines = [line('777', '41', now - 1000), line('999', '42', now - 1000)]

    expect(findEvidenceChatId(lines, '42', now)).toBe('999')
    expect(findEvidenceChatId(lines, '41', now)).toBe('777')
  })

  it('a message the log does not hold resolves to nothing', () => {
    expect(findEvidenceChatId([line('777', '41', Date.now())], '99', Date.now())).toBeNull()
  })

  it('a stale line cannot steer today\'s question: past the evidence window it is ignored', () => {
    const now = Date.now()
    const old = [line('777', '41', now - EVIDENCE_WINDOW_MS - 1000)]

    expect(findEvidenceChatId(old, '41', now)).toBeNull()
  })

  it('a line from the future is ignored too, so a forged timestamp cannot keep an id alive', () => {
    const now = Date.now()
    expect(findEvidenceChatId([line('777', '41', now + 120_000)], '41', now)).toBeNull()
  })

  it('a numeric chat_id resolves as its string form, the shape the row and the sender use', () => {
    const now = Date.now()
    const numeric = [JSON.stringify({ chat_id: 5116790011, message_id: '7', text: 'x', at: now })]

    expect(findEvidenceChatId(numeric, '7', now)).toBe('5116790011')
  })
})

describe('2. the resolved chat must be one the channel accepts', () => {
  it('reads the DM allowlist and leaves out groups, which are not people', () => {
    const access = JSON.stringify({ allowFrom: [777, '999', '-100123'], groups: { '-100456': true } })

    const allow = channelDmAllowlist(() => access)

    expect(allow.has('777')).toBe(true)
    expect(allow.has('999')).toBe(true)
    expect(allow.has('-100123')).toBe(false)
    expect(allow.has('-100456')).toBe(false)
  })

  it('an unreadable access.json gives an empty set, so nothing can be routed on a guess', () => {
    const allow = channelDmAllowlist(() => { throw new Error('ENOENT') })

    expect(allow.size).toBe(0)
  })
})

describe('3. only a request routed to this chat, and only the one-tap form', () => {
  it('matches the pending request whose origin is this chat', () => {
    createApproval({ id: 'aa11bb22-cccc', agent_id: 'kopy', category: 'email_send', action_description: 'Ajánlat az ügyfélnek', timeout_at: nowSec() + 1200, origin_chat_id: '999', origin_message_id: '42' })

    expect(routedApprovalMatch('aa11bb', '999')?.id).toBe('aa11bb22-cccc')
  })

  it('does NOT match the same request from another chat', () => {
    createApproval({ id: 'aa11bb22-cccc', agent_id: 'kopy', category: 'email_send', action_description: 'Ajánlat', timeout_at: nowSec() + 1200, origin_chat_id: '999', origin_message_id: '42' })

    expect(routedApprovalMatch('aa11bb', '777')).toBeNull()
  })

  it('does NOT match a request that was never routed (the owner\'s own queue)', () => {
    createApproval({ id: 'dd44ee55-ffff', agent_id: 'mike', category: 'email_send', action_description: 'Sajat keres', timeout_at: nowSec() + 1200 })

    expect(routedApprovalMatch('dd44ee', '999')).toBeNull()
  })

  it('an ambiguous prefix matches nothing, so no letter goes out on a guess', () => {
    createApproval({ id: 'beef0001-aaaa', agent_id: 'kopy', category: 'email_send', action_description: 'Egyik', timeout_at: nowSec() + 1200, origin_chat_id: '999' })
    createApproval({ id: 'beef0002-bbbb', agent_id: 'kopy', category: 'email_send', action_description: 'Masik', timeout_at: nowSec() + 1200, origin_chat_id: '999' })

    expect(routedApprovalMatch('beef', '999')).toBeNull()
  })

  it('an expired window matches nothing', () => {
    createApproval({ id: 'c0ffee11-dead', agent_id: 'kopy', category: 'email_send', action_description: 'Lejart', timeout_at: nowSec() - 60, origin_chat_id: '999' })

    expect(routedApprovalMatch('c0ffee', '999')).toBeNull()
  })

  it('a prefix shorter than four characters matches nothing', () => {
    createApproval({ id: 'f00d1234-aaaa', agent_id: 'kopy', category: 'email_send', action_description: 'Rovid', timeout_at: nowSec() + 1200, origin_chat_id: '999' })

    expect(routedApprovalMatch('f0', '999')).toBeNull()
  })

  it('deciding writes the row and records the deciding chat, NOT the owner', () => {
    createApproval({ id: 'aa11bb22-cccc', agent_id: 'kopy', category: 'email_send', action_description: 'Ajánlat az ügyfélnek', timeout_at: nowSec() + 1200, origin_chat_id: '999', origin_message_id: '42' })
    const a = routedApprovalMatch('aa11bb', '999')!

    const text = routedApprovalDecisionText(a, 'approve', '999')

    expect(text).toContain('JÓVÁHAGYVA')
    const row = getApproval('aa11bb22-cccc')!
    expect(row.status).toBe('approved')
    expect(row.resolved_by).toBe('origin:999')
  })

  it('the receipt reads back WHAT was decided, so a wrong target shows before the letter', () => {
    createApproval({ id: 'aa11bb22-cccc', agent_id: 'kopy', category: 'email_send', action_description: 'Ajánlat az ügyfélnek', action_payload: JSON.stringify({ to: ['ugyfel@pelda.hu'] }), timeout_at: nowSec() + 1200, origin_chat_id: '999' })
    const a = routedApprovalMatch('aa11bb', '999')!

    const text = routedApprovalDecisionText(a, 'reject', '999')

    expect(text).toContain('ELUTASÍTVA')
    expect(text).toContain('email_send')
    expect(text).toContain('Ajánlat az ügyfélnek')
  })

  it('a second decision on the same request fails instead of deciding twice', () => {
    createApproval({ id: 'aa11bb22-cccc', agent_id: 'kopy', category: 'email_send', action_description: 'Ajánlat', timeout_at: nowSec() + 1200, origin_chat_id: '999' })
    const a = routedApprovalMatch('aa11bb', '999')!
    routedApprovalDecisionText(a, 'approve', '999')

    expect(routedApprovalDecisionText(a, 'reject', '999')).toContain('más döntés született')
    expect(getApproval('aa11bb22-cccc')?.status).toBe('approved')
  })
})

describe('4. nothing else opens from a chat that is not the owner\'s', () => {
  it('recognises the one-tap form parseCommand produces', () => {
    const parsed = parseCommand('/approve_aa11bb')!

    expect(parseRoutedDecision(parsed)).toEqual({ prefix: 'aa11bb', action: 'approve' })
  })

  it('does NOT recognise the typed form: that one addresses a request by the owner\'s list position', () => {
    expect(parseRoutedDecision(parseCommand('/approvals 1 approve aa11')!)).toBeNull()
  })

  it('does NOT recognise a bare /approvals listing', () => {
    expect(parseRoutedDecision(parseCommand('/approvals')!)).toBeNull()
  })

  it('does NOT recognise any other command, not even another write', () => {
    for (const cmd of ['/model opus', '/board', '/context clear', '/stop']) {
      expect(parseRoutedDecision(parseCommand(cmd)!)).toBeNull()
    }
  })

  it('does not recognise renew, which is still unwritten', () => {
    expect(parseRoutedDecision({ name: 'approvals', args: ['id:aa11bb', 'renew'] })).toBeNull()
  })
})
