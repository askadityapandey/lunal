import type { AgentKind } from '@lunal/shared'
import type { Prisma, ProviderCredential } from '../generated/prisma/client.js'
import { getAgent } from '../agents/registry.js'
import { HttpError } from '../lib/http-error.js'
import { prisma } from '../lib/prisma.js'
import { ensureAgentInstalled } from './agent-run-service.js'
import { agentSetup, keepRefreshedLogin } from './credential-service.js'
import { followDaemon } from './daemon-gateway.js'
import { callSandbox } from './daemon-service.js'
import { discovering } from './model-discovery-state.js'
import { createSandbox, destroySandbox } from './sandbox-service.js'

/*
 * Some agent keys can't list their models from the outside: a Claude
 * subscription token, an OpenCode or Pi plan login. Only the agent knows what
 * that account may use. So before the first task, Lunal starts the agent in a
 * short-lived sandbox of the user's, asks it (the daemon's `agent.discover`,
 * which sends no prompt), keeps the list on the key and ends the sandbox.
 */

/** Agents the daemon can ask before they run. */
const DISCOVERABLE = new Set<AgentKind>(['claude-code', 'opencode', 'pi'])
/** The sandbox's whole life, an agent install included; it's ended sooner when done. */
const SANDBOX_LIFETIME_MS = 15 * 60_000
const DISCOVER_CALL_MS = 120_000
/** Where the agent starts: there's no repo, and it reads nothing there. */
const DISCOVER_CWD = '/tmp'

/** Discoveries in flight, by key: one at a time each. */
const running = discovering
/** When each key was last asked: each try costs a sandbox, so a failed one waits a while. */
const triedAt = new Map<string, number>()
const RETRY_MS = 6 * 60 * 60_000
/** Sandboxes whose daemon predates `agent.discover` (CI hasn't published one with it): no point trying until then. */
let unsupportedUntil = 0
const UNSUPPORTED_RETRY_MS = 24 * 60 * 60_000

/** Whether this key's models come from asking its agent. */
export const canDiscover = (credential: ProviderCredential) => {
  if (credential.kind !== 'AGENT' || credential.status !== 'VALID') return false
  const agent = getAgent(credential.provider)
  return !!agent && DISCOVERABLE.has(agent.runtime.kind)
}

/** The sandbox key to run discovery on: the user's default, else any that works. */
const sandboxKeyFor = async (userId: string) => {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { defaultSandboxCredentialId: true } })
  const keys = await prisma.providerCredential.findMany({
    where: { userId, kind: 'SANDBOX', status: 'VALID' },
    orderBy: { createdAt: 'asc' },
    select: { id: true },
  })
  return keys.find((key) => key.id === user?.defaultSandboxCredentialId)?.id ?? keys[0]?.id ?? null
}

const discover = async (credential: ProviderCredential) => {
  const userId = credential.userId
  const agent = getAgent(credential.provider)!
  const sandboxKey = await sandboxKeyFor(userId)
  // No sandbox provider yet: the first task (or a later listing) lists them.
  if (!sandboxKey) return
  const sandbox = await createSandbox(userId, { credentialId: sandboxKey, timeoutMs: SANDBOX_LIFETIME_MS })
  triedAt.set(credential.id, Date.now())
  const started = Date.now()
  let unfollow = () => {}
  try {
    await ensureAgentInstalled({ userId, sandboxId: sandbox.id, credential })
    // Signing in may refresh a plan login, which cancels the stored one: the new one is kept, as in a task.
    unfollow = followDaemon(sandbox.id, {
      onEvent: (name, data) => {
        if (name === 'agent.login') void keepRefreshedLogin(userId, data as { id: string; content: string }).catch(() => {})
      },
      onDisconnect: () => {},
    })
    const { models, commands } = await callSandbox(
      userId,
      sandbox.id,
      'agent.discover',
      { agent: agent.runtime.kind, cwd: DISCOVER_CWD, ...agentSetup(credential) },
      { timeoutMs: DISCOVER_CALL_MS },
    )
    await prisma.providerCredential.update({
      where: { id: credential.id },
      data: {
        ...(models.length && { models: models.slice(0, 500) as unknown as Prisma.InputJsonValue }),
        ...(commands.length && { commands: commands.slice(0, 500) as unknown as Prisma.InputJsonValue }),
      },
    })
    console.info('[models] discovered', {
      credentialId: credential.id,
      agent: agent.info.id,
      models: models.length,
      ms: Date.now() - started,
    })
  } finally {
    unfollow()
    await destroySandbox(userId, sandbox.id).catch((error: unknown) =>
      console.warn('[models] discovery sandbox left running', {
        sandboxId: sandbox.id,
        error: error instanceof Error ? error.message : error,
      }),
    )
  }
}

/**
 * Lists the key's models by starting its agent in a short-lived sandbox.
 * Never throws: with no sandbox provider, or if the agent can't say, the key
 * keeps what it has and the first task fills it in.
 */
export const discoverModels = (credential: ProviderCredential, options: { force?: boolean } = {}) => {
  if (!canDiscover(credential)) return Promise.resolve()
  const inflight = running.get(credential.id)
  if (inflight) return inflight
  if (Date.now() < unsupportedUntil) return Promise.resolve()
  if (!options.force && Date.now() - (triedAt.get(credential.id) ?? 0) < RETRY_MS) return Promise.resolve()
  const job = discover(credential)
    .catch((error: unknown) => {
      // A sandbox whose daemon predates `agent.discover`: it can't be asked yet.
      const old = error instanceof HttpError && error.code === 'daemon_unknown_method'
      if (old) unsupportedUntil = Date.now() + UNSUPPORTED_RETRY_MS
      console.warn(old ? '[models] sandbox daemon can’t discover yet' : '[models] discovery failed', {
        credentialId: credential.id,
        error: error instanceof Error ? error.message : error,
      })
    })
    .finally(() => running.delete(credential.id))
  running.set(credential.id, job)
  return job
}
