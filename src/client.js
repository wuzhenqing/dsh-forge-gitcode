import { GitCodeCliError } from './runner.js'

const AUTHENTICATION = /unauthori[sz]ed|unauthenticated|not logged in|requires authentication|invalid[_ -]?token|token (?:is )?(?:invalid|expired)|HTTP (?:401|403)|认证|未登录|权限/i
const NETWORK_HINT = /network|timeout|timed out|connection|dial tcp|temporary|EOF|reset by peer|no such host/i
const HTTP_STATUS = /(?:HTTP|status)\s*[:=]?\s*(\d{3})\b/i

/** @param {string} text @returns {unknown | undefined} */
export function parseJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** @param {{ stdout?: string, stderr?: string }} output @returns {number | null} */
export function statusOf(output) {
  const match = HTTP_STATUS.exec(output.stderr ?? '') ?? HTTP_STATUS.exec(output.stdout ?? '')
  return match === null ? null : Number(match[1])
}

/** @param {{ stdout?: string, stderr?: string, exitCode?: number }} output @returns {string} */
export function messageOf(output) {
  const text = `${output.stderr ?? ''}\n${output.stdout ?? ''}`.trim()
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  const errorLine = lines.find(line => /^Error:/i.test(line))
  if (errorLine !== undefined) return errorLine.replace(/^Error:\s*/i, '')
  return lines[0] ?? `GitCode CLI exited with status ${output.exitCode ?? 'unknown'}`
}

/**
 * Map a failed read command to a forge failure.
 * @param {{ stdout: string, stderr: string, exitCode: number }} output
 * @returns {{ code: 'not-found' | 'unauthenticated' | 'too-large' | 'stale' | 'rate-limited' | 'unsupported' | 'tool-missing' | 'unavailable', message: string }}
 */
export function failureForOutput(output) {
  const status = statusOf(output)
  const message = messageOf(output)
  if (output.exitCode === 3 || status === 404) return { code: 'not-found', message }
  if (output.exitCode === 4 || status === 401 || status === 403 || AUTHENTICATION.test(`${output.stderr}\n${output.stdout}`)) {
    return { code: 'unauthenticated', message }
  }
  if (status === 429) return { code: 'rate-limited', message }
  if (status === 413) return { code: 'too-large', message }
  return { code: 'unavailable', message }
}

/**
 * Map a failed write command to an action failure.
 * @param {{ stdout: string, stderr: string, exitCode: number }} output
 * @returns {{ code: 'unauthenticated' | 'stale' | 'failed' | 'unknown', message: string }}
 */
export function actionFailureForOutput(output) {
  const status = statusOf(output)
  const message = messageOf(output)
  if (output.exitCode === 4 || status === 401 || status === 403 || AUTHENTICATION.test(`${output.stderr}\n${output.stdout}`)) {
    return { code: 'unauthenticated', message }
  }
  if (output.exitCode === 3 || status === 404 || output.exitCode === 5 || status === 409) return { code: 'failed', message }
  if (status !== null && status >= 500) return { code: 'unknown', message }
  if (status === null && (output.exitCode === 1 || output.exitCode === 124) && NETWORK_HINT.test(`${output.stderr}\n${output.stdout}`)) {
    return { code: 'unknown', message }
  }
  return { code: 'failed', message }
}

/** @param {unknown} error @returns {{ code: string, message: string }} */
function failureFromRunnerError(error) {
  if (error instanceof GitCodeCliError) {
    if (error.code === 'tool-missing') return { code: 'tool-missing', message: error.message }
    if (error.code === 'output-limit') return { code: 'too-large', message: error.message }
    if (error.code === 'timeout') return { code: 'unavailable', message: error.message }
    return { code: 'unavailable', message: error.message }
  }
  return { code: 'unavailable', message: error instanceof Error ? error.message : String(error) }
}

/** Shared GitCode CLI access for the provider and its domain implementations. */
export class GitCodeClient {
  /**
   * @param {(args: readonly string[], signal: AbortSignal, options?: { input?: string, host: string }) => Promise<{ exitCode: number, stdout: string, stderr: string }>} runner
   * @param {{ hosts: readonly string[], maxComments: number }} limits
   */
  constructor(runner, limits) {
    this.runner = runner
    this.hosts = [...new Set(limits.hosts.map(host => host.toLowerCase()))]
    this.served = new Set(this.hosts)
    this.maxComments = limits.maxComments
  }

  /** @param {string} host @returns {boolean} */
  serves(host) {
    return this.served.has(host.toLowerCase())
  }

  /** @param {string} host @returns {{ code: 'unavailable', message: string } | undefined} */
  hostFailure(host) {
    return this.serves(host) ? undefined : {
      code: 'unavailable',
      message: `forge-gitcode does not serve ${host}; add it to the provider's hosts configuration`,
    }
  }

  /**
   * Run one command without mapping its exit code.
   * @param {readonly string[]} args
   * @param {AbortSignal} signal
   * @param {{ input?: string, host: string }} [options]
   */
  async run(args, signal, options) {
    return await this.runner(args, signal, options)
  }

  /**
   * Run a JSON-returning CLI command.
   * @param {string} host
   * @param {readonly string[]} args
   * @param {AbortSignal} signal
   * @returns {Promise<{ ok: true, body: unknown } | { ok: false, failure: { code: string, message: string } }>}
   */
  async commandJson(host, args, signal) {
    const failure = this.hostFailure(host)
    if (failure !== undefined) return { ok: false, failure }
    let output
    try {
      output = await this.runner(args, signal, { host })
    } catch (error) {
      if (signal?.aborted) throw signal.reason
      return { ok: false, failure: failureFromRunnerError(error) }
    }
    if (output.exitCode !== 0) return { ok: false, failure: failureForOutput(output) }
    const body = parseJson(output.stdout)
    if (body === undefined) return { ok: false, failure: { code: 'unavailable', message: 'GitCode returned output that is not JSON' } }
    return { ok: true, body }
  }

  /**
   * Read a GitCode REST resource through `gitcode api`.
   * @param {string} host
   * @param {string} path
   * @param {AbortSignal} signal
   */
  async restJson(host, path, signal) {
    return await this.commandJson(host, ['api', path], signal)
  }

  /**
   * Run one write command without retrying.
   * @param {string} host
   * @param {readonly string[]} args
   * @param {AbortSignal} signal
   * @param {string} [input]
   * @returns {Promise<{ ok: true, output: { exitCode: number, stdout: string, stderr: string } } | { ok: false, failure: { code: 'unauthenticated' | 'stale' | 'failed' | 'unknown', message: string }, output?: { exitCode: number, stdout: string, stderr: string } }>}
   */
  async commandWrite(host, args, signal, input) {
    const refusal = this.hostFailure(host)
    if (refusal !== undefined) return { ok: false, failure: { code: 'failed', message: refusal.message } }
    let output
    try {
      output = await this.runner(args, signal, { host, input })
    } catch (error) {
      if (signal?.aborted) throw signal.reason
      if (error instanceof GitCodeCliError && (error.code === 'timeout' || error.code === 'output-limit')) {
        return { ok: false, failure: { code: 'unknown', message: error.message } }
      }
      return { ok: false, failure: { code: 'failed', message: error instanceof Error ? error.message : String(error) } }
    }
    if (output.exitCode === 0) return { ok: true, output }
    return { ok: false, failure: actionFailureForOutput(output), output }
  }

  /**
   * Send a REST write through `gitcode api`.
   * @param {string} host
   * @param {readonly string[]} args arguments after `api`, such as `--method POST --input -`
   * @param {AbortSignal} signal
   * @param {string} [input]
   */
  async apiWrite(host, args, signal, input) {
    return await this.commandWrite(host, ['api', ...args], signal, input)
  }

  /**
   * Read the signed-in login for a host, or null when it is not known.
   * @param {string} host
   * @param {AbortSignal} signal
   * @returns {Promise<string | null>}
   */
  async viewerLogin(host, signal) {
    let output
    try {
      output = await this.runner(['auth', 'status', '--hostname', host, '--json'], signal, { host })
    } catch (error) {
      if (signal?.aborted) throw signal.reason
      return null
    }
    const body = parseJson(output.stdout)
    if (body !== null && typeof body === 'object' && typeof body.username === 'string' && body.username.length > 0) {
      return body.username
    }
    return null
  }

  /** @param {{ repository: { owner: string, name: string } }} ref @returns {string} */
  repoSlug(ref) {
    return `${ref.repository.owner}/${ref.repository.name}`
  }
}
