import { beforeEach, describe, expect, test, vi } from 'vitest'

/*
 * The discovery job's lifecycle with the outside world stubbed: a sandbox is
 * made, the agent asked, the list kept on the key, and the sandbox always ends.
 */

const calls: string[] = []
const db = {
  user: { findUnique: vi.fn() },
  providerCredential: { findMany: vi.fn(), update: vi.fn() },
}
const callSandbox = vi.fn()
const createSandbox = vi.fn()
const destroySandbox = vi.fn()

vi.mock('../src/lib/prisma.js', () => ({ prisma: db }))
vi.mock('../src/agents/registry.js', () => ({
  getAgent: (id: string) =>
    ({
      'claude-code': { info: { id: 'claude-code' }, runtime: { kind: 'claude-code' } },
      codex: { info: { id: 'codex' }, runtime: { kind: 'codex' } },
    })[id],
}))
vi.mock('../src/services/agent-run-service.js', () => ({ ensureAgentInstalled: vi.fn(async () => void calls.push('install')) }))
vi.mock('../src/services/credential-service.js', () => ({
  agentSetup: () => ({ env: { CLAUDE_CODE_OAUTH_TOKEN: 'x' } }),
  keepRefreshedLogin: vi.fn(),
}))
vi.mock('../src/services/daemon-gateway.js', () => ({ followDaemon: () => () => {} }))
vi.mock('../src/services/daemon-service.js', () => ({ callSandbox: (...args: unknown[]) => callSandbox(...args) }))
vi.mock('../src/services/sandbox-service.js', () => ({
  createSandbox: (...args: unknown[]) => createSandbox(...args),
  destroySandbox: (...args: unknown[]) => destroySandbox(...args),
}))

const key = (id: string, provider = 'claude-code') => ({ id, userId: 'u1', kind: 'AGENT', status: 'VALID', provider }) as never

const load = async () => {
  vi.resetModules()
  return import('../src/services/model-discovery.ts')
}

beforeEach(() => {
  calls.length = 0
  vi.clearAllMocks()
  db.user.findUnique.mockResolvedValue({ defaultSandboxCredentialId: 'sb2' })
  db.providerCredential.findMany.mockResolvedValue([{ id: 'sb1' }, { id: 'sb2' }])
  db.providerCredential.update.mockResolvedValue({})
  createSandbox.mockImplementation(async () => (calls.push('create'), { id: 'box' }))
  destroySandbox.mockImplementation(async () => void calls.push('destroy'))
  callSandbox.mockImplementation(
    async () => (calls.push('discover'), { models: [{ id: 'opus', label: 'Opus 5.5' }], commands: [{ name: 'init' }] }),
  )
  vi.spyOn(console, 'info').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

describe('discoverModels', () => {
  test('asks the agent in a sandbox on the default key, keeps the list, ends the sandbox', async () => {
    const { discoverModels } = await load()
    await discoverModels(key('k1'))
    expect(calls).toEqual(['create', 'install', 'discover', 'destroy'])
    expect(createSandbox.mock.calls[0]![1]).toMatchObject({ credentialId: 'sb2' })
    expect(callSandbox.mock.calls[0]![2]).toBe('agent.discover')
    expect(callSandbox.mock.calls[0]![3]).toMatchObject({ agent: 'claude-code', cwd: '/tmp', env: { CLAUDE_CODE_OAUTH_TOKEN: 'x' } })
    expect(db.providerCredential.update).toHaveBeenCalledWith({
      where: { id: 'k1' },
      data: { models: [{ id: 'opus', label: 'Opus 5.5' }], commands: [{ name: 'init' }] },
    })
  })

  test('ends the sandbox when the agent fails, and keeps the old list', async () => {
    callSandbox.mockRejectedValue(new Error('boom'))
    const { discoverModels } = await load()
    await expect(discoverModels(key('k1'))).resolves.toBeUndefined()
    expect(calls).toEqual(['create', 'install', 'destroy'])
    expect(db.providerCredential.update).not.toHaveBeenCalled()
  })

  test('without a sandbox key, starts nothing', async () => {
    db.providerCredential.findMany.mockResolvedValue([])
    const { discoverModels } = await load()
    await discoverModels(key('k1'))
    expect(createSandbox).not.toHaveBeenCalled()
  })

  test('discovers immediately when a sandbox key is added after a skipped discovery', async () => {
    db.providerCredential.findMany.mockResolvedValue([])
    const { discoverModels } = await load()
    await discoverModels(key('k1'))
    expect(createSandbox).not.toHaveBeenCalled()

    db.providerCredential.findMany.mockResolvedValue([{ id: 'sb2' }])
    await discoverModels(key('k1'))
    expect(createSandbox).toHaveBeenCalledTimes(1)
    expect(callSandbox).toHaveBeenCalledTimes(1)
    expect(db.providerCredential.update).toHaveBeenCalled()
  })

  test('keeps the six-hour cooldown after an attempt that started a sandbox fails', async () => {
    let now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now)
    try {
      callSandbox.mockRejectedValue(new Error('agent failed'))
      const { discoverModels } = await load()
      await discoverModels(key('k1'))
      now += 6 * 60 * 60_000 - 1
      await discoverModels(key('k1'))
      expect(createSandbox).toHaveBeenCalledTimes(1)
      expect(destroySandbox).toHaveBeenCalledTimes(1)

      now += 1
      await discoverModels(key('k1'))
      expect(createSandbox).toHaveBeenCalledTimes(2)
      expect(destroySandbox).toHaveBeenCalledTimes(2)
    } finally {
      clock.mockRestore()
    }
  })

  test('does not start the cooldown when sandbox creation fails', async () => {
    createSandbox.mockRejectedValueOnce(new Error('provider unavailable'))
    const { discoverModels } = await load()
    await discoverModels(key('k1'))
    await discoverModels(key('k1'))
    expect(createSandbox).toHaveBeenCalledTimes(2)
    expect(callSandbox).toHaveBeenCalledTimes(1)
    expect(destroySandbox).toHaveBeenCalledTimes(1)
  })

  test('skips agents that list models themselves, and keys that aren’t valid', async () => {
    const { discoverModels } = await load()
    await discoverModels(key('k1', 'codex'))
    await discoverModels({ ...(key('k2') as object), status: 'INVALID' } as never)
    expect(createSandbox).not.toHaveBeenCalled()
  })

  test('one discovery per key at a time, and a recent try isn’t repeated unless forced', async () => {
    const { discoverModels } = await load()
    await Promise.all([discoverModels(key('k1')), discoverModels(key('k1'))])
    expect(createSandbox).toHaveBeenCalledTimes(1)
    await discoverModels(key('k1'))
    expect(createSandbox).toHaveBeenCalledTimes(1)
    await discoverModels(key('k1'), { force: true })
    expect(createSandbox).toHaveBeenCalledTimes(2)
  })

  test('an old sandbox daemon pauses discovery for every key', async () => {
    const { discoverModels } = await load()
    // The same class the job checks against (modules were reloaded).
    const { HttpError } = await import('../src/lib/http-error.ts')
    callSandbox.mockRejectedValue(new HttpError(502, 'daemon_unknown_method', 'Unknown method "agent.discover".'))
    await discoverModels(key('k1'))
    await discoverModels(key('k2'), { force: true })
    expect(createSandbox).toHaveBeenCalledTimes(1)
    expect(destroySandbox).toHaveBeenCalledTimes(1)
  })
})
