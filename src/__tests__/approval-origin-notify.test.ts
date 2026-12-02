// MEGBIZO1202, the delivery side: WHICH chat the request is asked of.
//
// Until this change every request went to the single configured owner chat, so on an install that
// serves several people the owner was asked about a letter they never ordered, and the person who
// did order it never saw the question. A request whose origin the server could prove now goes to
// that person instead, and deliberately NOT as a copy to both: the operator's decision (2026-12-02)
// was that the question belongs to whoever gave the instruction, "and certainly not to me".
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { initDatabase, createApproval } from '../db.js'

const sends: Array<{ chat: string; text: string }> = []
vi.mock('../web/telegram.js', async (orig) => ({
  ...(await orig<typeof import('../web/telegram.js')>()),
  sendTelegramMessage: async (_token: string, chat: string, text: string) => { sends.push({ chat, text }); return 4242 },
}))
vi.mock('../notify.js', () => ({
  sendOwnerSlackDm: async () => ({ attempted: false, sent: false }),
  sendOwnerMessage: async () => ({ sent: true }),
  sendOwnerSlackDmTo: async () => ({ attempted: false, sent: false }),
  slackTargetFor: () => null,
  noticeTargetDrift: () => {},
  notifyChannel: async () => {},
  notifyTelegram: async () => {},
  notifySecurityEvent: async () => {},
}))
vi.mock('../owner-chat.js', async (orig) => ({
  ...(await orig<typeof import('../owner-chat.js')>()),
  resolveOwnerChatId: () => OWNER,
  ownerAlertChatOverride: () => null,
}))
vi.mock('../config.js', async (orig) => {
  const real = await orig<typeof import('../config.js')>()
  return { ...real, CHANNEL_PROVIDER: 'telegram', TELEGRAM_BOT_TOKEN: '123:abc', MAIN_AGENT_ID: 'mike' }
})

const OWNER = '42'
const COLLEAGUE = '999'
const { _notifyOwnerForTest } = await import('../web/routes/approvals.js')

const settle = () => new Promise((r) => setTimeout(r, 20))
const nowSec = () => Math.floor(Date.now() / 1000)
let n = 0
const request = (origin: string | null) => createApproval({
  id: `origin-notify-${n++}`,
  agent_id: 'kopy',
  category: 'email_send',
  action_description: 'Ajánlat az ügyfélnek',
  timeout_at: nowSec() + 1800,
  origin_chat_id: origin,
  origin_message_id: origin ? '42' : null,
})

beforeEach(() => { initDatabase(':memory:'); sends.length = 0 })

describe('where an approval request is asked', () => {
  it('a request with no proven origin still goes to the configured owner, exactly as before', async () => {
    _notifyOwnerForTest(request(null), 'hu')
    await settle()

    expect(sends.map(s => s.chat)).toEqual([OWNER])
  })

  it('a routed request goes to the chat its instruction came from', async () => {
    _notifyOwnerForTest(request(COLLEAGUE), 'hu')
    await settle()

    expect(sends.map(s => s.chat)).toEqual([COLLEAGUE])
  })

  it('the owner gets no copy of a routed request: that was the point of the change', async () => {
    _notifyOwnerForTest(request(COLLEAGUE), 'hu')
    await settle()

    expect(sends.some(s => s.chat === OWNER)).toBe(false)
    expect(sends).toHaveLength(1)
  })

  it('the text is the same request text, not a shortened or different one', async () => {
    _notifyOwnerForTest(request(COLLEAGUE), 'hu')
    _notifyOwnerForTest(request(null), 'hu')
    await settle()

    expect(sends).toHaveLength(2)
    expect(sends[0].text).toContain('Ajánlat az ügyfélnek')
    // The two differ only in the address, so a routed person reads exactly what the owner would.
    expect(sends[0].text.replace(/origin-notify-\d+/g, 'ID')).toBe(sends[1].text.replace(/origin-notify-\d+/g, 'ID'))
  })
})
