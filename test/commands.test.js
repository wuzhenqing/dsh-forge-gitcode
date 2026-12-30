import test from 'node:test'
import assert from 'node:assert/strict'
import { makeCommandRule } from '../src/commands.js'

const rule = makeCommandRule({ id: 'forge-gitcode-gitcode', executable: 'gitcode', lookupExecutable: 'gitcode' })

test('builds valid option lists and page pattern', () => {
  for (const group of [rule.references, rule.apiRequests]) {
    const all = [...group.valueOptions, ...group.flagOptions]
    assert.equal(new Set(all).size, all.length)
    for (const option of all) assert.match(option, /^(?:-[A-Za-z\d]|--[A-Za-z\d][\w-]*)$/)
  }
  assert.doesNotThrow(() => new RegExp(rule.changeRequestPath))
  assert.match('https://gitcode.com/o/r/merge_requests/1', new RegExp(rule.changeRequestPath))
  assert.match('https://gitcode.com/o/r/pulls/1', new RegExp(rule.changeRequestPath))
})

test('selects a PR number with a repository through a lookup', () => {
  const selected = rule.select({
    kind: 'reference',
    subcommand: ['pr', 'view'],
    operands: ['12'],
    values: [['-R', 'owner/repo']],
  })
  assert.deepEqual(selected, { lookup: ['gitcode', 'api', 'repos/owner/repo/pulls/12', '--jq', '.html_url'] })
})

test('selects direct and API PR URLs', () => {
  assert.deepEqual(rule.select({
    kind: 'reference', subcommand: ['pr', 'view'], operands: ['https://gitcode.com/o/r/merge_requests/9'], values: [],
  }), { url: 'https://gitcode.com/o/r/merge_requests/9' })
  assert.deepEqual(rule.select({
    kind: 'api-request', subcommand: ['api'], operands: ['repos/o/r/pulls/3/files'], values: [],
  }), { lookup: ['gitcode', 'api', 'repos/o/r/pulls/3', '--jq', '.html_url'] })
  assert.deepEqual(rule.select({
    kind: 'api-request', subcommand: ['api'], operands: ['https://api.gitcode.com/api/v5/repos/o/r/pulls/4'], values: [],
  }), { url: 'https://gitcode.com/o/r/merge_requests/4' })
})
