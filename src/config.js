import { isHost } from './urls.js'

export const DEFAULT_OPTIONS = Object.freeze({
  gitcodeCommand: 'gitcode',
  hosts: Object.freeze(['gitcode.com']),
  timeoutMs: 30_000,
  maxOutputBytes: 8_388_608,
  maxReviewThreads: 1_000,
  snapshotBatchSize: 8,
  briefBatchSize: 25,
  maxCommits: 250,
  maxViewerItems: 50,
})

const MAX_TIMER_DELAY_MS = 2_147_483_647
const MAX_VIEWER_ITEMS = 100

/**
 * Validate and fill defaults for the provider configuration.
 * Mirrors the GitHub/GitLab provider options where GitCode has an equivalent.
 * @param {Record<string, unknown>} [config]
 */
export function resolveConfig(config = {}) {
  const input = config !== null && typeof config === 'object' ? config : {}
  const gitcodeCommand = typeof input.gitcodeCommand === 'string' ? input.gitcodeCommand.trim()
    : (typeof input.command === 'string' ? input.command.trim() : DEFAULT_OPTIONS.gitcodeCommand)
  if (gitcodeCommand.length === 0) throw new Error('forge-gitcode: gitcodeCommand must not be empty')
  const rawHosts = input.hosts === undefined ? [...DEFAULT_OPTIONS.hosts] : input.hosts
  if (!Array.isArray(rawHosts) || rawHosts.length === 0) throw new Error('forge-gitcode: hosts must be a non-empty array of host names')
  const hosts = []
  for (const value of rawHosts) {
    if (typeof value !== 'string' || !isHost(value.trim())) {
      throw new Error(`forge-gitcode: invalid host ${JSON.stringify(value)}`)
    }
    const host = value.trim().toLowerCase()
    if (!hosts.includes(host)) hosts.push(host)
  }
  const timeoutMs = input.timeoutMs === undefined ? DEFAULT_OPTIONS.timeoutMs : input.timeoutMs
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMER_DELAY_MS) {
    throw new Error(`forge-gitcode: timeoutMs must be a positive integer no greater than ${MAX_TIMER_DELAY_MS}`)
  }
  const positive = (name) => {
    const value = input[name] === undefined ? DEFAULT_OPTIONS[name] : input[name]
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`forge-gitcode: ${name} must be a positive safe integer`)
    return value
  }
  const maxViewerItems = positive('maxViewerItems')
  if (maxViewerItems > MAX_VIEWER_ITEMS) throw new Error(`forge-gitcode: maxViewerItems must be no greater than ${MAX_VIEWER_ITEMS}`)
  return {
    gitcodeCommand,
    hosts,
    timeoutMs,
    maxOutputBytes: positive('maxOutputBytes'),
    maxReviewThreads: positive('maxReviewThreads'),
    snapshotBatchSize: positive('snapshotBatchSize'),
    briefBatchSize: positive('briefBatchSize'),
    maxCommits: positive('maxCommits'),
    maxViewerItems,
  }
}
