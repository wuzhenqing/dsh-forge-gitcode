import { parseChangeRequestUrl, parseRemoteUrl } from './urls.js'

const REFERENCE_VALUE_OPTIONS = [
  '--repo', '-R', '--body', '-b', '--body-file', '-F', '--comment', '--comment-file', '--discussion', '--path', '--position',
  '--method', '-m', '--label', '--add-label', '--remove-label', '--title', '-t', '--base', '-B', '--head', '-H', '--milestone',
  '--limit', '-L', '--state', '-s', '--sort', '--direction', '--page', '--per-page', '--draft',
  '--add-reviewer', '--remove-reviewer', '--add-assignee', '--remove-assignee', '--add-tester', '--mergers',
]
const REFERENCE_FLAG_OPTIONS = [
  '--json', '--web', '-w', '--comments', '--yes', '--ready', '-r', '--wip', '--approve', '-a', '--request', '--force',
  '--delete-branch', '--fill', '--paginate',
]
const API_VALUE_OPTIONS = ['--method', '-X', '--input', '--field', '-f', '--header', '-H', '--jq', '--output', '-o']
const API_FLAG_OPTIONS = ['--include', '-i', '--paginate', '--slurp', '--silent']
const REFERENCE_SUBCOMMANDS = [
  ['pr', 'comment', 'resolve'], ['pr', 'comment', 'unresolve'], ['pr', 'comment', 'edit'], ['pr', 'comment', 'delete'],
  ['pr', 'view'], ['pr', 'edit'], ['pr', 'checkout'], ['pr', 'close'], ['pr', 'reopen'], ['pr', 'merge'], ['pr', 'ready'],
  ['pr', 'review'], ['pr', 'diff'], ['pr', 'comments'], ['pr', 'comment'], ['pr', 'reply'], ['pr', 'issues'], ['pr', 'reviews'],
]

/**
 * Split an `owner/repo` argument into owner and repository name.
 * @param {string} value
 * @returns {{ owner: string, name: string } | undefined}
 */
function splitRepository(value) {
  const slash = value.lastIndexOf('/')
  if (slash <= 0 || slash === value.length - 1) return undefined
  return { owner: value.slice(0, slash), name: value.slice(slash + 1) }
}

/** @param {string} executable @param {string} owner @param {string} name @param {number} number @returns {readonly string[]} */
function lookupFor(executable, owner, name, number) {
  return [executable, 'api', `repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls/${number}`, '--jq', '.html_url']
}

/**
 * Resolve a literal `pr ... <number>` command to a page URL or to a read-only lookup.
 * @param {{ operands: readonly string[], values: readonly (readonly [string, string])[] }} command
 * @param {string} executable
 */
function selectReference(command, executable) {
  const [selector] = command.operands
  if (typeof selector !== 'string') return undefined
  const direct = parseChangeRequestUrl(selector)
  if (direct !== undefined) {
    return { url: `https://${direct.host}/${direct.owner}/${direct.name}/merge_requests/${direct.number}` }
  }
  const numberMatch = /^#?([1-9]\d*)$/.exec(selector)
  if (numberMatch === null) return undefined
  const number = Number(numberMatch[1])
  if (!Number.isSafeInteger(number)) return undefined
  const repository = command.values.findLast(([option]) => option === '--repo' || option === '-R')?.[1]
  if (repository === undefined) return undefined
  const remote = parseRemoteUrl(repository)
  if (remote !== undefined) {
    return { url: `https://${remote.host}/${remote.owner}/${remote.name}/merge_requests/${number}` }
  }
  const parsed = splitRepository(repository)
  if (parsed === undefined) return undefined
  return { lookup: lookupFor(executable, parsed.owner, parsed.name, number) }
}

/**
 * Resolve a `gitcode api repos/owner/repo/pulls/<number>...` command.
 * @param {{ operands: readonly string[] }} command
 * @param {string} executable
 */
function selectApi(command, executable) {
  const [endpoint] = command.operands
  if (typeof endpoint !== 'string') return undefined
  const bare = endpoint.split(/[?#]/, 1)[0]
  let host
  let path = bare
  if (/^https?:\/\//i.test(bare)) {
    try {
      const url = new URL(bare)
      host = url.host
      path = url.pathname
    } catch {
      return undefined
    }
  }
  const match = /^(?:\/)?(?:api\/v5\/)?repos\/([^/]+)\/([^/]+)\/pulls\/([1-9]\d*)(?:\/|$)/.exec(path)
  if (match === null) return undefined
  let owner
  let name
  try {
    owner = decodeURIComponent(match[1])
    name = decodeURIComponent(match[2])
  } catch {
    return undefined
  }
  const number = Number(match[3])
  if (!owner || !name || !Number.isSafeInteger(number)) return undefined
  if (host !== undefined) {
    const webHost = host.replace(/^api\./i, '')
    return { url: `https://${webHost}/${owner}/${name}/merge_requests/${number}` }
  }
  return { lookup: lookupFor(executable, owner, name, number) }
}

/**
 * Build a forge-session command rule for one executable name.
 * @param {{ id: string, executable: string, lookupExecutable: string }} options
 */
export function makeCommandRule({ id, executable, lookupExecutable }) {
  return {
    id,
    version: 1,
    executable,
    creates: [['pr', 'create']],
    references: {
      subcommands: REFERENCE_SUBCOMMANDS,
      valueOptions: REFERENCE_VALUE_OPTIONS,
      flagOptions: REFERENCE_FLAG_OPTIONS,
    },
    apiRequests: {
      subcommands: [['api']],
      valueOptions: API_VALUE_OPTIONS,
      flagOptions: API_FLAG_OPTIONS,
    },
    changeRequestPath: '\\/(?:merge_requests|pulls)\\/\\d+',
    urlMembers: ['html_url', 'web_url'],
    select: (command) => command.kind === 'api-request'
      ? selectApi(command, lookupExecutable)
      : selectReference(command, lookupExecutable),
  }
}

/**
 * Rules for the usual GitCode CLI executable names.
 * @param {string} configuredCommand
 */
export function commandRules(configuredCommand) {
  const names = new Set(['gitcode', 'gc'])
  const base = configuredCommand.split(/[/\\\\]/).pop()
  if (base !== undefined && /^[A-Za-z\d][\w.-]*$/.test(base)) names.add(base)
  return [...names].map(executable => makeCommandRule({
    id: `forge-gitcode-${executable}`,
    executable,
    lookupExecutable: configuredCommand,
  }))
}
