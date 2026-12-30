import assert from 'node:assert/strict'
import { resolveConfig } from '../src/config.js'
import { GitCodeProvider, changeRequestKey } from '../src/provider.js'
import { createRunner } from '../src/runner.js'

const repoSlug = process.env.GITCODE_REPO ?? 'atomgit-cli/cli'
const prNumber = Number(process.env.GITCODE_PR ?? '660')
const [owner, name] = repoSlug.split('/')
const options = resolveConfig({ hosts: ['gitcode.com'] })
const runner = createRunner({
  command: options.gitcodeCommand,
  timeoutMs: options.timeoutMs,
  maxOutputBytes: options.maxOutputBytes,
})
const provider = new GitCodeProvider(runner, options)
const repository = { forge: 'gitcode', host: 'gitcode.com', owner, name }
const ref = { repository, number: prNumber }
const signal = AbortSignal.timeout(120_000)

const readiness = await provider.readiness('gitcode.com', signal)
console.log('readiness', readiness)
assert.equal(readiness.state, 'ready')

assert.deepEqual(provider.repositoryFromRemote(`https://gitcode.com/${repoSlug}.git`), repository)
assert.deepEqual(provider.changeRequestFromUrl(`https://gitcode.com/${repoSlug}/merge_requests/${prNumber}`), ref)
assert.equal(provider.changeRequestUrl(ref), `https://gitcode.com/${repoSlug}/merge_requests/${prNumber}`)
assert.equal(provider.changeRequestFromUrl('https://github.com/o/r/pull/1'), undefined)

const statuses = await provider.status.fetch([ref], signal)
const snapshot = statuses.get(changeRequestKey(ref))
console.log('status', { state: snapshot.state, draft: snapshot.draft, headSha: snapshot.headSha, title: snapshot.title, reviewers: snapshot.reviewers?.length, checks: snapshot.checks?.length, checksRollup: snapshot.checksRollup })
assert.ok(snapshot && typeof snapshot === 'object' && 'headSha' in snapshot)
assert.equal(snapshot.url, provider.changeRequestUrl(ref))
assert.match(snapshot.headSha, /^[0-9a-f]{40}$/)
assert.ok(Array.isArray(snapshot.checks))
assert.ok(['none', 'pending', 'success', 'failure'].includes(snapshot.checksRollup))

const diff = await provider.code.diff(ref, snapshot.headSha, signal)
assert.equal(typeof diff, 'string')
assert.match(diff, /^diff --git /)
console.log('diff bytes', diff.length, 'files', (diff.match(/^diff --git /gm) ?? []).length)

const history = await provider.code.history.commits(ref, signal)
assert.ok(history && typeof history === 'object' && Array.isArray(history.commits))
assert.equal(history.headSha, snapshot.headSha)
console.log('history', { commits: history.commits.length, truncated: history.truncated, first: history.commits[0]?.sha, last: history.commits.at(-1)?.sha })
if (snapshot.baseSha) {
  const compare = await provider.code.history.compare(ref, snapshot.baseSha, snapshot.headSha, signal)
  assert.equal(typeof compare, 'string')
  assert.match(compare, /^diff --git /)
  console.log('compare bytes', compare.length)
  const mergeBase = await provider.code.mergeBase(ref, snapshot.baseSha, snapshot.headSha, signal)
  assert.equal(typeof mergeBase, 'string')
  console.log('mergeBase', mergeBase)
}

const readme = await provider.code.fileText(ref, snapshot.headSha, 'README.md', signal)
assert.equal(typeof readme, 'string')
assert.ok(readme.length > 0)
console.log('README chars', readme.length, 'url', provider.code.fileUrl(ref, snapshot.headSha, 'README.md'))

const description = await provider.discussion.readDescription(ref, signal)
assert.equal(typeof description.body, 'string')
assert.ok(Array.isArray(description.labels))
assert.ok(description.labels.every(label => typeof label.name === 'string' && (label.color === null || typeof label.color === 'string')))
console.log('description', { labels: description.labels.length, bodyChars: description.body.length })

const activity = await provider.discussion.readActivity(ref, signal)
assert.ok(Array.isArray(activity.items))
console.log('activity items', activity.items.length, 'truncated', activity.truncated)

const review = await provider.review.read(ref, snapshot.headSha, signal)
assert.equal(review.headSha, snapshot.headSha)
console.log('review', { viewer: review.viewer, threads: review.threads.length, truncated: review.truncated, events: review.reviewEvents })

const branch = snapshot.headBranch
if (branch !== snapshot.baseBranch) {
  const found = await provider.findByHead(repository, branch, signal)
  console.log('findByHead', branch, Array.isArray(found) ? found.map(item => item.number) : found)
  if (Array.isArray(found) && found.some(item => item.number === prNumber)) {
    console.log('findByHead included the tested pull request')
  }
}

const authored = await provider.viewer.list({
  host: 'gitcode.com', filter: 'authored', repository: null, limit: 5, state: 'open', order: 'updated', author: null,
}, signal)
assert.ok(Array.isArray(authored.items))
console.log('viewer authored', { total: authored.total, items: authored.items.length })
const counts = await provider.viewer.count('gitcode.com', signal)
assert.ok(counts instanceof Map)
console.log('viewer counts', Object.fromEntries(counts))

console.log('live check passed')
