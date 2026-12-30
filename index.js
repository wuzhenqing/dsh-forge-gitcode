import { commandRules } from './src/commands.js'
import { resolveConfig } from './src/config.js'
import { GitCodeProvider } from './src/provider.js'
import { createRunner } from './src/runner.js'

export const name = 'forge-gitcode'
export const inject = ['forge']

/**
 * Register the GitCode provider and, when forge-session is mounted, its CLI command rules.
 * @param {any} ctx
 * @param {Record<string, unknown>} [config]
 */
export function apply(ctx, config = {}) {
  const options = resolveConfig(config)
  const runner = createRunner({
    command: options.gitcodeCommand,
    timeoutMs: options.timeoutMs,
    maxOutputBytes: options.maxOutputBytes,
  })
  const provider = new GitCodeProvider(runner, options)
  ctx.forge.register(provider)
  ctx.inject(['forgeSession'], (scope) => {
    for (const rule of commandRules(options.gitcodeCommand)) scope.forgeSession.registerCommands(rule)
  })
}
