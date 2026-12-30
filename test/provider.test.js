import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveConfig } from '../src/config.js'
import { snapshotOf, changeRequestKey, checkStateOf, checksRollupOf, isoFromTimestamp } from '../src/provider.js'

test('fills GitHub-style provider defaults and validates limits', () => {
  const options = resolveConfig()
  assert.equal(options.gitcodeCommand, 'gitcode')
  assert.deepEqual(options.hosts, ['gitcode.com'])
  assert.equal(options.maxViewerItems, 50)
  assert.equal(options.snapshotBatchSize, 8)
  assert.throws(() => resolveConfig({ maxViewerItems: 101 }), /maxViewerItems/)
  assert.throws(() => resolveConfig({ hosts: [] }), /hosts/)
  assert.equal(resolveConfig({ command: 'gc' }).gitcodeCommand, 'gc')
})

test('maps GitCode Actions states and timestamps', () => {
  assert.equal(checkStateOf('COMPLETED'), 'success')
  assert.equal(checkStateOf('FAILED'), 'failure')
  assert.equal(checkStateOf('RUNNING'), 'pending')
  assert.equal(checkStateOf('CANCELED'), 'cancelled')
  assert.equal(checkStateOf('IGNORED'), 'skipped')
  assert.equal(checkStateOf('OTHER'), 'neutral')
  assert.equal(checksRollupOf([]), 'none')
  assert.equal(checksRollupOf([{ state: 'success' }]), 'success')
  assert.equal(checksRollupOf([{ state: 'success' }, { state: 'pending' }]), 'pending')
  assert.equal(checksRollupOf([{ state: 'success' }, { state: 'failure' }]), 'failure')
  assert.equal(isoFromTimestamp(1797493745000), '2026-12-17T07:49:05.000Z')
  assert.equal(isoFromTimestamp(1797493745), '2026-12-17T07:49:05.000Z')
  assert.equal(isoFromTimestamp(0), null)
})

test('maps check details into the forge snapshot', () => {
  const repository = { forge: 'gitcode', host: 'gitcode.com', owner: 'o', name: 'r' }
  const ref = { repository, number: 3 }
  const snapshot = snapshotOf(ref, { state: 'open', head: { sha: 'a'.repeat(40) } }, {}, 'gitcode.com', {
    checks: [{ name: 'CI', state: 'success', url: null, workflow: 'CI', startedAt: null, completedAt: null, rerun: null }],
    checksRollup: 'success',
    checksTruncated: true,
  })
  assert.equal(snapshot.checks.length, 1)
  assert.equal(snapshot.checksRollup, 'success')
  assert.equal(snapshot.checksTruncated, true)
})

test('maps a GitCode pull request snapshot to the forge contract', () => {
  const repository = { forge: 'gitcode', host: 'gitcode.com', owner: 'o', name: 'r' }
  const ref = { repository, number: 3 }
  const pr = {
    number: 3, title: 'Feature', state: 'open', draft: false, user: { login: 'alice' },
    head: { ref: 'feature', sha: 'a'.repeat(40) }, base: { ref: 'main', sha: 'b'.repeat(40) },
    additions: 4, deletions: 2, mergeable: true,
    mergeable_state: { state: true, merge_request_switch: { merge_method: 'merge', disable_squash_merge: false } },
    requested_reviewers: [{ login: 'bob', avatar_url: null, code_owner: false }],
    updated_at: '2026-12-30T00:00:00Z', created_at: '2026-12-29T00:00:00Z',
  }
  const snapshot = snapshotOf(ref, pr, { approval_reviewers: [{ login: 'carol', accept_status: 'true' }] }, 'gitcode.com')
  assert.equal(snapshot.url, 'https://gitcode.com/o/r/merge_requests/3')
  assert.equal(snapshot.state, 'open')
  assert.equal(snapshot.mergeability, 'mergeable')
  assert.equal(snapshot.mergeReady, true)
  assert.deepEqual(snapshot.mergeMethods, ['merge', 'squash', 'rebase'])
  assert.equal(snapshot.reviewDecision, 'approved')
  assert.deepEqual(snapshot.reviewers.map(item => [item.login, item.verdict, item.requested]), [
    ['carol', 'approved', false], ['bob', null, true],
  ])
  assert.deepEqual(snapshot.stateChanges, ['draft', 'close'])
  assert.equal(changeRequestKey(ref), 'gitcode:gitcode.com/o/r#3')
})
