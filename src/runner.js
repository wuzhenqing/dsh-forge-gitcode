import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'

/** Environment names that must not leak into a child CLI process. */
const SENSITIVE_ENV = /KEY|PASSWORD|SECRET|TOKEN/i

/** GitCode CLI variables that would redirect requests away from the host this provider names. */
const REDIRECTING_ENV = new Set([
  'GC_HOST', 'GC_TOKEN', 'GITCODE_TOKEN', 'GC_REPO', 'GC_REMOTE_ALIAS', 'GIT_REMOTE_ALIAS', 'GIT_REMOTE_URL_VAR',
  'GITCODE_HOST', 'GITCODE_API_HOST', 'GITCODE_TOKEN_FILE', 'GC_TOKEN_FILE',
])

/** A failure of the GitCode CLI process before it produced an exit code. */
export class GitCodeCliError extends Error {
  /**
   * @param {string} message
   * @param {'tool-missing' | 'timeout' | 'output-limit' | 'unavailable' | 'cancelled'} code
   */
  constructor(message, code) {
    super(message)
    this.name = 'GitCodeCliError'
    this.code = code
  }
}

/**
 * Build the environment for one GitCode CLI call.
 * Credential-shaped variables are removed like DSH's other CLI providers do, so the CLI uses its own stored login.
 * The target host is always explicit and update checks, prompts, and color output are disabled.
 * @param {string} host
 * @returns {Record<string, string>}
 */
export function environmentFor(host) {
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    if (SENSITIVE_ENV.test(key) || key.toUpperCase().startsWith('DSH_')) continue
    if (REDIRECTING_ENV.has(key)) continue
    env[key] = value
  }
  env.GC_HOST = host
  env.GC_NO_UPDATE_CHECK = '1'
  env.NO_COLOR = '1'
  env.TERM = 'dumb'
  return env
}

/**
 * Create a runner that executes the configured GitCode CLI with literal arguments.
 * @param {{ command: string, timeoutMs: number, maxOutputBytes: number }} config
 * @returns {(args: readonly string[], signal: AbortSignal, options?: { input?: string, host: string }) => Promise<{ exitCode: number, stdout: string, stderr: string }>}
 */
export function createRunner(config) {
  return async function run(args, signal, options = {}) {
    if (signal?.aborted) throw signal.reason ?? new GitCodeCliError('GitCode CLI call was cancelled', 'cancelled')
    const host = options.host
    if (typeof host !== 'string' || host.length === 0) throw new Error('forge-gitcode: no host named for a CLI call')
    const argv = ['--no-interactive', '--no-update-check', ...args]
    return await new Promise((resolve, reject) => {
      let settled = false
      let stdout = ''
      let stderr = ''
      let stdoutBytes = 0
      let stderrBytes = 0
      let timedOut = false
      let outputLimited = false
      let child
      const finish = (failure, value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener?.('abort', onAbort)
        if (failure !== undefined) reject(failure)
        else resolve(value)
      }
      const stop = () => {
        if (child !== undefined && child.exitCode === null && !child.killed) {
          child.kill('SIGTERM')
          const killer = setTimeout(() => {
            if (child.exitCode === null) child.kill('SIGKILL')
          }, 2000)
          killer.unref?.()
        }
      }
      const onAbort = () => {
        stop()
        finish(signal.reason instanceof Error ? signal.reason : new GitCodeCliError('GitCode CLI call was cancelled', 'cancelled'))
      }
      const timer = setTimeout(() => {
        timedOut = true
        stop()
        finish(new GitCodeCliError(`GitCode CLI timed out after ${config.timeoutMs}ms`, 'timeout'))
      }, config.timeoutMs)
      timer.unref?.()
      try {
        child = spawn(config.command, argv, {
          cwd: tmpdir(),
          env: environmentFor(host),
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        })
      } catch (error) {
        finish(new GitCodeCliError(`GitCode CLI could not start: ${error instanceof Error ? error.message : String(error)}`, 'unavailable'))
        return
      }
      child.on('error', (error) => {
        if (error?.code === 'ENOENT') {
          finish(new GitCodeCliError(`GitCode CLI was not found: ${config.command}. Install it with: npx -y atomgit-cli@latest install`, 'tool-missing'))
        } else {
          finish(new GitCodeCliError(`GitCode CLI could not start: ${error instanceof Error ? error.message : String(error)}`, 'unavailable'))
        }
      })
      child.stdout?.on('data', (chunk) => {
        if (settled) return
        stdoutBytes += chunk.length
        if (stdoutBytes > config.maxOutputBytes) {
          outputLimited = true
          stop()
          finish(new GitCodeCliError(`GitCode CLI output exceeds maxOutputBytes (${config.maxOutputBytes})`, 'output-limit'))
          return
        }
        stdout += chunk.toString('utf8')
      })
      child.stderr?.on('data', (chunk) => {
        if (settled) return
        stderrBytes += chunk.length
        if (stderrBytes > config.maxOutputBytes) {
          outputLimited = true
          stop()
          finish(new GitCodeCliError(`GitCode CLI error output exceeds maxOutputBytes (${config.maxOutputBytes})`, 'output-limit'))
          return
        }
        stderr += chunk.toString('utf8')
      })
      child.on('close', (code, signalName) => {
        if (settled) return
        if (timedOut || outputLimited) return
        if (signal?.aborted) {
          finish(signal.reason instanceof Error ? signal.reason : new GitCodeCliError('GitCode CLI call was cancelled', 'cancelled'))
          return
        }
        if (code === null) {
          finish(new GitCodeCliError(`GitCode CLI ended without an exit code${signalName === null ? '' : ` (${signalName})`}`, 'unavailable'))
          return
        }
        finish(undefined, { exitCode: code, stdout, stderr })
      })
      child.stdin?.on('error', () => {})
      signal?.addEventListener?.('abort', onAbort, { once: true })
      if (options.input === undefined) child.stdin?.end()
      else child.stdin?.end(options.input)
    })
  }
}
