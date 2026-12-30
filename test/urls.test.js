import test from 'node:test'
import assert from 'node:assert/strict'
import { apiRepoPath, changeRequestUrl, parseChangeRequestUrl, parseRemoteUrl, prApiPath, repositoryOf, diffPositionOf } from '../src/urls.js'

test('parses GitCode remote URLs', () => {
  assert.deepEqual(parseRemoteUrl('https://gitcode.com/atomgit-cli/cli.git'), { host: 'gitcode.com', owner: 'atomgit-cli', name: 'cli' })
  assert.deepEqual(parseRemoteUrl('git@gitcode.com:atomgit-cli/cli.git'), { host: 'gitcode.com', owner: 'atomgit-cli', name: 'cli' })
  assert.deepEqual(parseRemoteUrl('ssh://git@gitcode.com/group/sub/repo'), { host: 'gitcode.com', owner: 'group/sub', name: 'repo' })
  assert.deepEqual(parseRemoteUrl('https://github.com/owner/repo.git'), { host: 'github.com', owner: 'owner', name: 'repo' })
})

test('parses canonical and legacy pull request URLs', () => {
  const canonical = parseChangeRequestUrl('https://gitcode.com/atomgit-cli/cli/merge_requests/660?tab=files#note_1')
  assert.deepEqual(canonical, { host: 'gitcode.com', owner: 'atomgit-cli', name: 'cli', number: 660 })
  assert.deepEqual(parseChangeRequestUrl('https://gitcode.com/owner/repo/pulls/12'), { host: 'gitcode.com', owner: 'owner', name: 'repo', number: 12 })
  assert.equal(parseChangeRequestUrl('https://gitcode.com/owner/repo/issues/12'), undefined)
  assert.equal(parseChangeRequestUrl('https://gitcode.com/owner/repo/merge_requests/0'), undefined)
})

test('builds GitCode API paths and canonical web URLs', () => {
  const repository = { forge: 'gitcode', host: 'gitcode.com', owner: 'group/sub', name: 'repo' }
  const ref = { repository, number: 7 }
  assert.equal(apiRepoPath(repository), 'repos/group%2Fsub/repo')
  assert.equal(prApiPath(ref, '/files'), 'repos/group%2Fsub/repo/pulls/7/files')
  assert.equal(changeRequestUrl(ref), 'https://gitcode.com/group/sub/repo/merge_requests/7')
  assert.deepEqual(repositoryOf({ host: 'GITCODE.COM', owner: 'o', name: 'r' }), { forge: 'gitcode', host: 'gitcode.com', owner: 'o', name: 'r' })
})

test('reads diff positions from GitCode shapes', () => {
  assert.equal(diffPositionOf(42), 42)
  assert.equal(diffPositionOf('17'), 17)
  assert.equal(diffPositionOf({ new_line: 9 }), 9)
  assert.equal(diffPositionOf({ line: { new: '3' } }), 3)
  assert.equal(diffPositionOf(null), undefined)
})
