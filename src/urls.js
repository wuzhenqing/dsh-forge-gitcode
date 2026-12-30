/** Host, namespace, project, and pull-request URL mapping for GitCode. */

const SEGMENT = /^[A-Za-z0-9_.-]+$/
const HOST = /^[a-z\d.-]+(?::\d+)?$/i

/** @param {string} value @returns {boolean} */
export function isSegment(value) {
  return SEGMENT.test(value) && value !== '.' && value !== '..'
}

/** @param {string} host @returns {boolean} */
export function isHost(host) {
  return HOST.test(host) && !host.startsWith('.') && !host.endsWith('.')
}

/**
 * Split a repository path.
 * @param {string} host
 * @param {readonly string[]} parts
 * @returns {{ host: string, owner: string, name: string } | undefined}
 */
export function location(host, parts) {
  if (parts.length < 2 || !parts.every(isSegment)) return undefined
  return { host: host.toLowerCase(), owner: parts.slice(0, -1).join('/'), name: parts.slice(-1).join('') }
}

/**
 * Parse a Git remote URL, including scp-like SSH remotes.
 * @param {string} url
 * @returns {{ host: string, owner: string, name: string } | undefined}
 */
export function parseRemoteUrl(url) {
  const trimmed = url.trim()
  const scheme = /^https?:\/\/(?:[^@/]+@)?([^/:]+(?::\d+)?)\/(.+)$/i.exec(trimmed)
    ?? /^(?:ssh|git):\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+)$/i.exec(trimmed)
  const scp = scheme === null ? /^(?:[^@/:]+@)?([^/:]+):(?!\/\/)(.+)$/.exec(trimmed) : null
  const match = scheme ?? scp
  if (match === null) return undefined
  const [, host = '', path = ''] = match
  return location(host, path.replace(/\/+$/, '').replace(/\.git$/i, '').split('/'))
}

/**
 * Parse a GitCode pull-request web URL.
 * Accepts the canonical `/merge_requests/<number>` and the `/pulls/<number>` form used by API/CLI output.
 * @param {string} url
 * @returns {{ host: string, owner: string, name: string, number: number } | undefined}
 */
export function parseChangeRequestUrl(url) {
  const match = /^https?:\/\/([^/]+)\/(.+?)\/(?:merge_requests|pulls)\/(\d+)(?:[/?#].*)?$/i.exec(url.trim())
  if (match === null) return undefined
  const [, host = '', path = '', digits = ''] = match
  const number = Number(digits)
  const parsed = location(host, path.split('/'))
  if (parsed === undefined || !Number.isSafeInteger(number) || number <= 0) return undefined
  return { ...parsed, number }
}

/**
 * @param {{ host: string, owner: string, name: string }} parsed
 * @returns {{ forge: string, host: string, owner: string, name: string }}
 */
export function repositoryOf(parsed) {
  return { forge: 'gitcode', host: parsed.host.toLowerCase(), owner: parsed.owner, name: parsed.name }
}

/**
 * Validate a pull request before its components reach an API path.
 * @param {{ repository: { owner: string, name: string }, number: number }} ref
 * @returns {{ owner: string, name: string, number: number }}
 */
export function checkedRef(ref) {
  const { owner, name } = ref.repository
  if (!owner.split('/').every(isSegment) || !isSegment(name)) {
    throw new Error(`forge-gitcode: invalid repository ${JSON.stringify(`${owner}/${name}`)}`)
  }
  if (!Number.isSafeInteger(ref.number) || ref.number <= 0) {
    throw new Error(`forge-gitcode: invalid pull request number ${ref.number}`)
  }
  return { owner, name, number: ref.number }
}

/** @param {{ owner: string, name: string }} repository @returns {string} */
export function apiRepoPath(repository) {
  if (!repository.owner.split('/').every(isSegment) || !isSegment(repository.name)) {
    throw new Error(`forge-gitcode: invalid repository ${JSON.stringify(`${repository.owner}/${repository.name}`)}`)
  }
  return `repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}`
}

/** @param {{ repository: { owner: string, name: string }, number: number }} ref @param {string} suffix @returns {string} */
export function prApiPath(ref, suffix = '') {
  checkedRef(ref)
  return `${apiRepoPath(ref.repository)}/pulls/${ref.number}${suffix}`
}

/** @param {{ host: string, owner: string, name: string }} ref @returns {string} */
export function canonicalUrl(ref) {
  return `https://${ref.host}/${ref.owner}/${ref.name}/merge_requests/${ref.number}`
}

/** @param {{ host: string, owner: string, name: string, number: number }} ref @returns {string} */
export function changeRequestUrl(ref) {
  return `https://${ref.repository.host}/${ref.repository.owner}/${ref.repository.name}/merge_requests/${ref.number}`
}

/** @param {string} path @returns {string} */
export function encodedPath(path) {
  return path.split('/').map(encodeURIComponent).join('/')
}

/** @param {string} host @param {string | null | undefined} url @returns {string | null} */
export function avatarUrlOf(host, url) {
  return url?.startsWith('/') === true ? `https://${host}${url}` : (url ?? null)
}

/** @param {unknown} value @returns {number | undefined} */
export function diffPositionOf(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value
  if (typeof value === 'string' && /^[1-9]\d*$/.test(value.trim())) return Number(value.trim())
  if (typeof value === 'object' && value !== null) {
    for (const key of ['new_line', 'newLine', 'line', 'position', 'new']) {
      const found = diffPositionOf(value[key])
      if (found !== undefined) return found
    }
  }
  return undefined
}

/** @param {string} text @returns {string} */
export function firstLine(text) {
  return text.split(/\r?\n/, 1)[0] ?? ''
}
