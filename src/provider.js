import { GitCodeClient, messageOf, parseJson, statusOf } from './client.js'
import { GitCodeCliError } from './runner.js'
import {
  apiRepoPath, changeRequestUrl as canonicalChangeRequestUrl, checkedRef, diffPositionOf, encodedPath,
  parseChangeRequestUrl, parseRemoteUrl, prApiPath, repositoryOf,
} from './urls.js'

const REVIEW_EVENTS = ['comment', 'approve', 'request-changes']
const MERGE_METHODS = ['merge', 'squash', 'rebase']

/** @param {unknown} value @returns {value is Record<string, any>} */
export function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** @param {{ repository: { forge: string, host: string, owner: string, name: string }, number: number }} ref @returns {string} */
export function changeRequestKey(ref) {
  const { forge, host, owner, name } = ref.repository
  return `${forge}:${host}/${owner}/${name}#${ref.number}`.toLowerCase()
}

/** @param {unknown} user @returns {{ login: string, avatarUrl: string | null, bot: boolean } | null} */
export function authorOf(user) {
  if (!isObject(user)) return null
  const login = typeof user.login === 'string' ? user.login : (typeof user.name === 'string' ? user.name : null)
  if (login === null || login.length === 0) return null
  return {
    login,
    avatarUrl: typeof user.avatar_url === 'string' && user.avatar_url.length > 0 ? user.avatar_url : null,
    bot: user.type === 'Bot' || user.bot === true,
  }
}

/** @param {Record<string, any>} pr @returns {'open' | 'closed' | 'merged'} */
export function normalizeState(pr) {
  if (pr.merged === true || String(pr.state).toLowerCase() === 'merged' || (typeof pr.merged_at === 'string' && pr.merged_at.length > 0)) return 'merged'
  const state = String(pr.state ?? '').toLowerCase()
  if (state === 'closed' || state === 'close' || state === 'locked') return 'closed'
  return 'open'
}

/** @param {unknown} entry @returns {'approved' | 'changes-requested' | 'commented' | 'dismissed' | null} */
function verdictOf(entry) {
  if (!isObject(entry)) return null
  const status = entry.accept_status
  const normalized = typeof status === 'string' ? status.toLowerCase() : status
  if (normalized === true || normalized === 'true' || normalized === 'approved' || normalized === 'accept' || normalized === 'accepted') return 'approved'
  if (normalized === 'reject' || normalized === 'rejected' || normalized === 'changes_requested' || normalized === 'changes-requested') return 'changes-requested'
  if (entry.accept === true && entry.accept_status === undefined) return 'approved'
  return null
}

/** @param {unknown} entry @returns {{ kind: 'user', login: string, avatarUrl: string | null, requested: boolean, codeOwner: boolean, verdict: ReturnType<typeof verdictOf>, reviewedSha: null } | undefined} */
function reviewerOf(entry) {
  if (!isObject(entry)) return undefined
  const login = typeof entry.login === 'string' ? entry.login : (typeof entry.name === 'string' ? entry.name : undefined)
  if (login === undefined || login.length === 0) return undefined
  const verdict = verdictOf(entry)
  return {
    kind: 'user',
    login,
    avatarUrl: typeof entry.avatar_url === 'string' && entry.avatar_url.length > 0 ? entry.avatar_url : null,
    requested: verdict === null,
    codeOwner: entry.code_owner === true,
    verdict,
    reviewedSha: null,
  }
}

/** @param {Record<string, any>} pr @param {unknown} reviewStates @returns {readonly any[]} */
function reviewersOf(pr, reviewStates) {
  const reviewers = new Map()
  const add = (entry) => {
    const reviewer = reviewerOf(entry)
    if (reviewer === undefined) return
    const key = reviewer.login.toLowerCase()
    const previous = reviewers.get(key)
    if (previous === undefined) {
      reviewers.set(key, reviewer)
    } else {
      reviewers.set(key, {
        ...previous,
        ...reviewer,
        requested: previous.requested || reviewer.requested,
        verdict: reviewer.verdict ?? previous.verdict,
        codeOwner: previous.codeOwner || reviewer.codeOwner,
      })
    }
  }
  if (isObject(reviewStates) && Array.isArray(reviewStates.approval_reviewers)) {
    for (const entry of reviewStates.approval_reviewers) add(entry)
  }
  if (Array.isArray(pr.requested_reviewers)) {
    for (const entry of pr.requested_reviewers) add({ ...entry, accept_status: entry?.accept_status ?? 'optional' })
  }
  return [...reviewers.values()]
}

/** @param {readonly any[]} reviewers @returns {'approved' | 'changes-requested' | 'review-required' | 'none'} */
function reviewDecisionOf(reviewers) {
  if (reviewers.some(reviewer => reviewer.verdict === 'changes-requested')) return 'changes-requested'
  if (reviewers.some(reviewer => reviewer.verdict === 'approved')) return 'approved'
  if (reviewers.some(reviewer => reviewer.requested)) return 'review-required'
  return 'none'
}

/** @param {Record<string, any>} pr @returns {'mergeable' | 'conflicting' | 'unknown'} */
function mergeabilityOf(pr) {
  if (pr.mergeable === true) return 'mergeable'
  if (pr.mergeable === false) return 'conflicting'
  return 'unknown'
}

/** @param {Record<string, any>} pr @returns {readonly string[]} */
function mergeMethodsOf(pr) {
  const switchValue = isObject(pr.mergeable_state) && isObject(pr.mergeable_state.merge_request_switch)
    ? pr.mergeable_state.merge_request_switch : null
  const methods = ['merge']
  if (switchValue?.disable_squash_merge !== true) methods.push('squash')
  methods.push('rebase')
  return methods.filter(method => MERGE_METHODS.includes(method))
}

/**
 * State changes GitCode's detail response indicates the viewer may attempt.
 * The response exposes edit/merge flags rather than a single viewerCanUpdate/Close/Reopen field, so this is conservative.
 * @param {Record<string, any>} pr
 * @param {'open' | 'closed' | 'merged'} state
 * @returns {readonly string[]}
 */
function stateChangesOf(pr, state) {
  if (state === 'merged') return []
  const mergeState = isObject(pr.mergeable_state) ? pr.mergeable_state : null
  if (state === 'closed') return mergeState?.merge_request_switch?.can_reopen === true ? ['reopen'] : []
  const canEdit = mergeState === null
    || mergeState.merge_by_self_passed === true
    || mergeState.merged_by_user_passed === true
    || mergeState.state === true
  if (!canEdit) return []
  return pr.draft === true ? ['ready', 'close'] : ['draft', 'close']
}

/**
 * Convert a GitCode timestamp (milliseconds or seconds) to ISO-8601.
 * @param {unknown} value
 * @returns {string | null}
 */
export function isoFromTimestamp(value) {
  const number = typeof value === 'string' ? Number(value) : value
  if (typeof number !== 'number' || !Number.isFinite(number) || number <= 0) return null
  const milliseconds = number >= 1_000_000_000_000 ? number : number * 1000
  const date = new Date(milliseconds)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

/**
 * Map a GitCode Actions run status to the forge check vocabulary.
 * @param {unknown} status
 * @returns {'pending' | 'success' | 'failure' | 'neutral' | 'skipped' | 'cancelled'}
 */
export function checkStateOf(status) {
  const value = String(status ?? '').toUpperCase()
  if (value === 'COMPLETED' || value === 'SUCCESS' || value === 'SUCCESSFUL') return 'success'
  if (value === 'FAILED' || value === 'FAILURE' || value === 'ERROR') return 'failure'
  if (['RUNNING', 'IN_PROGRESS', 'QUEUED', 'WAITING', 'PENDING', 'PAUSED', 'SUSPEND'].includes(value)) return 'pending'
  if (value === 'CANCELED' || value === 'CANCELLED') return 'cancelled'
  if (value === 'IGNORED' || value === 'SKIPPED') return 'skipped'
  return 'neutral'
}

/**
 * Combine GitCode workflow-run states into the checks rollup the forge contract expects.
 * @param {readonly { state: string }[]} checks
 * @returns {'none' | 'pending' | 'success' | 'failure'}
 */
export function checksRollupOf(checks) {
  if (checks.length === 0) return 'none'
  if (checks.some(check => check.state === 'failure' || check.state === 'cancelled')) return 'failure'
  if (checks.some(check => check.state === 'pending')) return 'pending'
  if (checks.some(check => check.state === 'success')) return 'success'
  return 'none'
}

/**
 * Build a provider-neutral snapshot from a GitCode pull request.
 * @param {{ repository: any, number: number }} ref
 * @param {Record<string, any>} pr
 * @param {unknown} reviewStates
 * @param {string} host
 * @param {{ unresolvedThreads?: number, threadsTruncated?: boolean, closingIssues?: readonly any[], closingIssuesTruncated?: boolean, checks?: readonly any[], checksRollup?: string, checksTruncated?: boolean }} [details]
 */
export function snapshotOf(ref, pr, reviewStates, host, details = {}) {
  const state = normalizeState(pr)
  const draft = pr.draft === true
  const reviewers = reviewersOf(pr, reviewStates)
  const mergeState = isObject(pr.mergeable_state) ? pr.mergeable_state : null
  const mergeReady = state === 'open' && !draft && (mergeState !== null ? mergeState.state === true : pr.mergeable === true)
  const updatedAt = typeof pr.updated_at === 'string' && pr.updated_at.length > 0 ? pr.updated_at
    : (typeof pr.created_at === 'string' && pr.created_at.length > 0 ? pr.created_at : new Date().toISOString())
  const closedAt = typeof pr.closed_at === 'string' && pr.closed_at.length > 0 ? pr.closed_at
    : (typeof pr.merged_at === 'string' && pr.merged_at.length > 0 ? pr.merged_at : null)
  const snapshot = {
    ref,
    url: canonicalChangeRequestUrl(ref),
    title: typeof pr.title === 'string' ? pr.title : '',
    state,
    draft,
    stateChanges: stateChangesOf(pr, state),
    author: isObject(pr.user) && typeof pr.user.login === 'string' ? pr.user.login : null,
    headBranch: isObject(pr.head) && typeof pr.head.ref === 'string' ? pr.head.ref : '',
    headSha: isObject(pr.head) && typeof pr.head.sha === 'string' ? pr.head.sha : '',
    baseBranch: isObject(pr.base) && typeof pr.base.ref === 'string' ? pr.base.ref : '',
    additions: Number.isFinite(pr.additions) ? pr.additions : 0,
    deletions: Number.isFinite(pr.deletions) ? pr.deletions : 0,
    mergeability: mergeabilityOf(pr),
    mergeReady,
    mergeMethods: mergeMethodsOf(pr),
    branchUpdates: [],
    reviewDecision: reviewDecisionOf(reviewers),
    reviewers,
    reviewersTruncated: false,
    canRequestReviews: false,
    checks: Array.isArray(details.checks) ? details.checks : [],
    checksRollup: typeof details.checksRollup === 'string' ? details.checksRollup : 'none',
    checksTruncated: details.checksTruncated === true,
    canRerunChecks: false,
    unresolvedThreads: Number.isSafeInteger(details.unresolvedThreads) ? details.unresolvedThreads : 0,
    threadsTruncated: details.threadsTruncated === true,
    closingIssues: Array.isArray(details.closingIssues) ? details.closingIssues : [],
    closingIssuesTruncated: details.closingIssuesTruncated === true,
    updatedAt,
    closedAt,
  }
  if (isObject(pr.base) && typeof pr.base.sha === 'string' && pr.base.sha.length > 0) snapshot.baseSha = pr.base.sha
  return snapshot
}

/**
 * Build a unified patch from GitCode's `/pulls/:number/files` response.
 * @param {readonly any[]} files
 * @returns {string}
 */
export function unifiedDiff(files) {
  let output = ''
  for (const file of files) {
    if (!isObject(file)) continue
    const status = typeof file.status === 'string' ? file.status.toLowerCase() : ''
    const isNew = file.new_file === true || status === 'added'
    const isDeleted = file.deleted_file === true || status === 'removed' || status === 'deleted'
    const isRenamed = file.renamed_file === true || status === 'renamed'
    const oldPath = typeof file.old_path === 'string' && file.old_path.length > 0 ? file.old_path
      : (typeof file.previous_filename === 'string' && file.previous_filename.length > 0 ? file.previous_filename
        : (isNew ? '' : file.filename))
    const newPath = typeof file.new_path === 'string' && file.new_path.length > 0 ? file.new_path : file.filename
    if (typeof oldPath !== 'string' || typeof newPath !== 'string') continue
    if (oldPath.length === 0 && newPath.length === 0) continue
    const from = oldPath.length > 0 ? oldPath : newPath
    const to = newPath.length > 0 ? newPath : oldPath
    output += `diff --git a/${from} b/${to}\n`
    if (isNew) output += `new file mode ${file.b_mode || '100644'}\n`
    if (isDeleted) output += `deleted file mode ${file.a_mode || '100644'}\n`
    if (isRenamed) output += `rename from ${from}\nrename to ${to}\n`
    if (isNew) output += `--- /dev/null\n+++ b/${to}\n`
    else if (isDeleted) output += `--- a/${from}\n+++ /dev/null\n`
    else output += `--- a/${from}\n+++ b/${to}\n`
    const patch = typeof file.patch === 'string' ? file.patch : (isObject(file.patch) && typeof file.patch.diff === 'string' ? file.patch.diff : '')
    if (file.too_large === true || patch.length === 0) {
      output += `Binary files a/${from} and b/${to} differ\n`
    } else {
      output += patch
      if (!patch.endsWith('\n')) output += '\n'
    }
  }
  return output
}

/** @param {string} text @returns {string} */
function firstLine(text) {
  return text.split(/\r?\n/, 1)[0] ?? ''
}

/**
 * Build a provider-neutral viewer list summary from a GitCode PR row.
 * @param {Record<string, any>} row
 * @param {{ repository: any, number: number }} ref
 * @param {'authored' | 'review-requested'} filter
 */
function viewerSummaryOf(row, ref, filter) {
  const state = normalizeState(row)
  const updatedAt = typeof row.updated_at === 'string' && row.updated_at.length > 0 ? row.updated_at
    : (typeof row.created_at === 'string' && row.created_at.length > 0 ? row.created_at : new Date().toISOString())
  const createdAt = typeof row.created_at === 'string' && row.created_at.length > 0 ? row.created_at : updatedAt
  return {
    ref,
    state,
    url: canonicalChangeRequestUrl(ref),
    title: typeof row.title === 'string' ? row.title : '',
    draft: row.draft === true,
    author: authorOf(row.user),
    headSha: isObject(row.diff_refs) && typeof row.diff_refs.head_sha === 'string' ? row.diff_refs.head_sha
      : (isObject(row.head) && typeof row.head.sha === 'string' ? row.head.sha : ''),
    checksRollup: 'none',
    reviewDecision: 'none',
    viewerReview: null,
    viewerRequest: filter === 'review-requested' ? { team: null } : null,
    updatedAt,
    createdAt,
  }
}

/** GitCode provider implementation for the DSH forge registry. */
export class GitCodeProvider {
  /**
   * @param {(args: readonly string[], signal: AbortSignal, options?: { input?: string, host: string }) => Promise<{ exitCode: number, stdout: string, stderr: string }>} runner
   * @param {ReturnType<typeof import('./config.js').resolveConfig>} options
   */
  constructor(runner, options) {
    this.options = options
    this.client = new GitCodeClient(runner, { hosts: options.hosts, maxComments: options.maxReviewThreads })
    this.forge = 'gitcode'
    this.hosts = this.client.hosts
    this.label = 'GitCode'
    this.changeRequestNoun = 'pull-request'
    const provider = this
    this.status = {
      snapshotBatchSize: options.snapshotBatchSize,
      briefs: {
        fetchBriefs: (refs, signal) => provider.fetchBriefs(refs, signal),
        briefBatchSize: options.briefBatchSize,
      },
      fetch: (refs, signal) => provider.fetchStatus(refs, signal),
      fetchChecks: (ref, signal) => provider.fetchChecks(ref, signal),
    }
    this.actions = {
      markReady: (ref, signal) => provider.markReady(ref, signal),
      merge: (ref, request, signal) => provider.mergeRequest(ref, request, signal),
      changeState: (ref, change, signal) => provider.changeState(ref, change, signal),
    }
    this.code = {
      diff: (ref, headSha, signal, base) => provider.diff(ref, headSha, signal, base),
      fileText: (ref, commit, path, signal) => provider.fileText(ref, commit, path, signal),
      fileUrl: (ref, commit, path) => provider.fileUrl(ref, commit, path),
      mergeBase: (ref, base, head, signal) => provider.mergeBase(ref, base, head, signal),
      history: {
        commits: (ref, signal) => provider.readHistoryCommits(ref, signal),
        compare: (ref, base, head, signal) => provider.compareCommits(ref, base, head, signal),
      },
    }
    this.review = {
      read: (ref, headSha, signal) => provider.readReview(ref, headSha, signal),
      write: (ref, write, signal) => provider.writeReview(ref, write, signal),
      submit: (ref, request, signal) => provider.submitReview(ref, request, signal),
    }
    this.discussion = {
      readDescription: (ref, signal) => provider.readDescription(ref, signal),
      readActivity: (ref, signal) => provider.readActivity(ref, signal),
      addComment: (ref, body, signal) => provider.addComment(ref, body, signal),
    }
    this.viewer = {
      hosts: this.hosts,
      filters: new Set(['authored', 'review-requested']),
      maxItems: options.maxViewerItems,
      list: (query, signal) => provider.listViewer(query, signal),
      count: (host, signal) => provider.countViewer(host, signal),
    }
  }

  repositoryFromRemote(url) {
    const location = parseRemoteUrl(url)
    if (location === undefined || !this.client.serves(location.host)) return undefined
    return repositoryOf(location)
  }

  changeRequestFromUrl(url) {
    const parsed = parseChangeRequestUrl(url)
    if (parsed === undefined || !this.client.serves(parsed.host)) return undefined
    return { repository: repositoryOf(parsed), number: parsed.number }
  }

  changeRequestUrl(ref) {
    return canonicalChangeRequestUrl(ref)
  }

  async readPull(ref, signal) {
    const failure = this.client.hostFailure(ref.repository.host)
    if (failure !== undefined) return { ok: false, failure }
    checkedRef(ref)
    return await this.client.commandJson(ref.repository.host,
      ['pr', 'view', String(ref.number), '-R', this.client.repoSlug(ref), '--json'], signal)
  }

  async readReviews(ref, signal) {
    const failure = this.client.hostFailure(ref.repository.host)
    if (failure !== undefined) return { ok: false, failure }
    checkedRef(ref)
    return await this.client.commandJson(ref.repository.host,
      ['pr', 'reviews', String(ref.number), '-R', this.client.repoSlug(ref), '--json'], signal)
  }

  async fetchStatus(refs, signal) {
    const results = new Map()
    const queue = [...refs]
    const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
      for (;;) {
        const ref = queue.shift()
        if (ref === undefined) return
        const key = changeRequestKey(ref)
        try {
          const [view, reviews, threads, issues] = await Promise.all([
            this.readPull(ref, signal), this.readReviews(ref, signal),
            this.readUnresolvedThreads(ref, signal), this.readClosingIssues(ref, signal),
          ])
          if (!view.ok) {
            results.set(key, view.failure)
            continue
          }
          const headSha = isObject(view.body) && isObject(view.body.head) && typeof view.body.head.sha === 'string' ? view.body.head.sha : ''
          const checks = headSha.length === 0 ? { checks: [], checksRollup: 'none', checksTruncated: true }
            : await this.readActionsChecks(ref, headSha, signal)
          results.set(key, snapshotOf(ref, view.body, reviews.ok ? reviews.body : undefined, ref.repository.host, {
            ...threads, ...issues, ...checks,
          }))
        } catch (error) {
          if (signal?.aborted) throw signal.reason
          results.set(key, { code: 'unavailable', message: error instanceof Error ? error.message : String(error) })
        }
      }
    })
    await Promise.all(workers)
    return results
  }

  async readUnresolvedThreads(ref, signal) {
    const failure = this.client.hostFailure(ref.repository.host)
    if (failure !== undefined) return { unresolvedThreads: 0, threadsTruncated: true }
    try {
      const result = await this.listComments(ref, signal)
      if (!result.ok) return { unresolvedThreads: 0, threadsTruncated: true }
      const threads = result.comments.filter(comment => isObject(comment) && typeof comment.diff_file === 'string' && comment.diff_file.length > 0)
      const unresolved = threads.filter(comment => comment.resolved !== true).length
      const truncated = result.truncated || threads.length > this.options.maxReviewThreads
      return { unresolvedThreads: Math.min(unresolved, this.options.maxReviewThreads), threadsTruncated: truncated }
    } catch (error) {
      if (signal?.aborted) throw signal.reason
      return { unresolvedThreads: 0, threadsTruncated: true }
    }
  }

  async readClosingIssues(ref, signal) {
    const failure = this.client.hostFailure(ref.repository.host)
    if (failure !== undefined) return { closingIssues: [], closingIssuesTruncated: true }
    try {
      const result = await this.client.restJson(ref.repository.host, `${prApiPath(ref)}/issues`, signal)
      if (!result.ok || !Array.isArray(result.body)) return { closingIssues: [], closingIssuesTruncated: true }
      const issues = []
      for (const issue of result.body) {
        if (!isObject(issue)) continue
        const number = Number(issue.number)
        if (!Number.isSafeInteger(number) || number <= 0) continue
        issues.push({
          repository: ref.repository,
          number,
          title: typeof issue.title === 'string' ? issue.title : '',
          state: String(issue.state).toLowerCase() === 'closed' ? 'closed' : 'open',
          url: typeof issue.html_url === 'string' ? issue.html_url : '',
        })
      }
      return { closingIssues: issues.slice(0, 100), closingIssuesTruncated: issues.length > 100 }
    } catch (error) {
      if (signal?.aborted) throw signal.reason
      return { closingIssues: [], closingIssuesTruncated: true }
    }
  }

  async listWorkflowRuns(ref, signal) {
    const failure = this.client.hostFailure(ref.repository.host)
    if (failure !== undefined) return { ok: false, failure }
    const checked = checkedRef(ref)
    const runs = []
    let total = 0
    let truncated = false
    for (let page = 1; page <= 5; page += 1) {
      const path = `/api/v8/repos/${encodeURIComponent(checked.owner)}/${encodeURIComponent(checked.name)}/actions/runs?pull_request_id=${ref.number}&per_page=100&page=${page}`
      const result = await this.client.restJson(ref.repository.host, path, signal)
      if (!result.ok) return { ok: false, failure: result.failure }
      if (!isObject(result.body) || !Array.isArray(result.body.workflow_runs)) {
        return { ok: false, failure: { code: 'unavailable', message: 'forge-gitcode: unexpected GitCode Actions response' } }
      }
      const pageRuns = result.body.workflow_runs
      runs.push(...pageRuns)
      const announced = Number(result.body.total_count)
      total = Number.isFinite(announced) && announced >= 0 ? announced : runs.length
      if (pageRuns.length < 100 || runs.length >= total) break
      if (page === 5) truncated = true
    }
    if (runs.length < total) truncated = true
    return { ok: true, runs, total, truncated }
  }

  async readActionsChecks(ref, headSha, signal) {
    const list = await this.listWorkflowRuns(ref, signal)
    if (!list.ok) return { checks: [], checksRollup: 'none', checksTruncated: true }
    const matching = list.runs.filter(run => isObject(run) && run.head_sha === headSha)
    const workflowCounts = new Map()
    for (const run of matching) {
      const workflow = typeof run.workflow_name === 'string' && run.workflow_name.length > 0
        ? run.workflow_name : (typeof run.workflow_id === 'string' && run.workflow_id.length > 0 ? run.workflow_id : 'GitCode Actions')
      workflowCounts.set(workflow, (workflowCounts.get(workflow) ?? 0) + 1)
    }
    const checks = matching.map((run) => {
      const workflow = typeof run.workflow_name === 'string' && run.workflow_name.length > 0
        ? run.workflow_name : (typeof run.workflow_id === 'string' && run.workflow_id.length > 0 ? run.workflow_id : 'GitCode Actions')
      const runNumber = Number(run.run_number)
      const name = (workflowCounts.get(workflow) ?? 0) > 1 && Number.isSafeInteger(runNumber)
        ? `${workflow} #${runNumber}` : workflow
      return {
        name,
        state: checkStateOf(run.status),
        url: null,
        workflow: typeof run.workflow_name === 'string' ? run.workflow_name : null,
        startedAt: isoFromTimestamp(run.start_time),
        completedAt: isoFromTimestamp(run.end_time),
        rerun: null,
      }
    })
    const checksTruncated = list.truncated || checks.length > 100
    const visible = checksTruncated && checks.length > 100 ? checks.slice(0, 100) : checks
    return { checks: visible, checksRollup: checksRollupOf(visible), checksTruncated }
  }

  async fetchBriefs(refs, signal) {
    const results = await this.fetchStatus(refs, signal)
    const briefs = new Map()
    for (const [key, value] of results) {
      if (value === null || typeof value !== 'object' || !('ref' in value)) {
        briefs.set(key, value)
        continue
      }
      briefs.set(key, {
        ref: value.ref,
        url: value.url,
        title: value.title,
        state: value.state,
        draft: value.draft,
        mergeability: value.mergeability,
        reviewDecision: value.reviewDecision,
        checksRollup: value.checksRollup,
      })
    }
    return briefs
  }

  async fetchChecks(ref, signal) {
    const results = await this.fetchStatus([ref], signal)
    return results.get(changeRequestKey(ref)) ?? { code: 'unavailable', message: 'GitCode returned no status for the pull request' }
  }

  async findByHead(repository, branch, signal) {
    const failure = this.client.hostFailure(repository.host)
    if (failure !== undefined) return { code: failure.code, message: `forge-gitcode: head branch lookup failed: ${failure.message}` }
    let repoPath
    try {
      repoPath = apiRepoPath(repository)
    } catch (error) {
      return { code: 'unavailable', message: `forge-gitcode: head branch lookup failed: ${error instanceof Error ? error.message : String(error)}` }
    }
    const [repo, listing] = await Promise.all([
      this.client.restJson(repository.host, repoPath, signal),
      this.client.restJson(repository.host,
        `${repoPath}/pulls?state=open&head=${encodeURIComponent(branch)}&sort=created&direction=desc&per_page=20`, signal),
    ])
    const refused = (item) => ({ code: item.code, message: `forge-gitcode: head branch lookup failed: ${item.message}` })
    if (!repo.ok) return refused(repo.failure)
    if (!listing.ok) return refused(listing.failure)
    if (isObject(repo.body) && repo.body.default_branch === branch) return []
    if (!Array.isArray(listing.body)) return { code: 'unavailable', message: 'forge-gitcode: unexpected GitCode response to the head branch lookup' }
    const targetRepo = `${repository.owner}/${repository.name}`.toLowerCase()
    const refs = []
    const seen = new Set()
    for (const pr of listing.body) {
      if (!isObject(pr) || !isObject(pr.head)) continue
      if (pr.head.ref !== branch) continue
      const headRepo = isObject(pr.head.repo) && typeof pr.head.repo.full_name === 'string' ? pr.head.repo.full_name : null
      if (headRepo !== null && headRepo.toLowerCase() !== targetRepo) continue
      if (!Number.isSafeInteger(pr.number) || pr.number <= 0 || seen.has(pr.number)) continue
      seen.add(pr.number)
      refs.push({ repository, number: pr.number })
    }
    return refs
  }

  async readiness(host, signal) {
    const failure = this.client.hostFailure(host)
    if (failure !== undefined) return { state: 'unavailable', message: failure.message, signIn: null }
    let output
    try {
      output = await this.client.run(['auth', 'status', '--hostname', host.toLowerCase(), '--json'], signal, { host: host.toLowerCase() })
    } catch (error) {
      if (signal?.aborted) throw signal.reason
      if (error instanceof GitCodeCliError && error.code === 'tool-missing') {
        return { state: 'tool-missing', message: error.message, signIn: null }
      }
      return { state: 'unavailable', message: error instanceof Error ? error.message : String(error), signIn: null }
    }
    const body = parseJson(output.stdout)
    const loggedIn = isObject(body) ? body.logged_in : undefined
    const tokenValid = isObject(body) ? body.token_valid : undefined
    if (output.exitCode === 0 && loggedIn !== false && tokenValid !== false) {
      return { state: 'ready', message: null, signIn: null }
    }
    if (output.exitCode === 4 || loggedIn === false || tokenValid === false) {
      return {
        state: 'unauthenticated',
        message: messageOf(output),
        signIn: { command: `${this.options.gitcodeCommand} auth login --hostname ${host.toLowerCase()}` },
      }
    }
    return { state: 'unavailable', message: messageOf(output), signIn: null }
  }

  async diff(ref, headSha, signal) {
    const failure = this.client.hostFailure(ref.repository.host)
    if (failure !== undefined) return failure
    const view = await this.readPull(ref, signal)
    if (!view.ok) return view.failure
    const pr = view.body
    if (!isObject(pr) || !isObject(pr.head) || typeof pr.head.sha !== 'string') {
      return { code: 'unavailable', message: 'forge-gitcode: GitCode returned no head commit for the pull request' }
    }
    if (pr.head.sha !== headSha) return { code: 'stale', message: `forge-gitcode: pull request head moved to ${pr.head.sha}` }
    const files = await this.client.restJson(ref.repository.host, prApiPath(ref, '/files'), signal)
    if (!files.ok) return files.failure
    if (!Array.isArray(files.body)) return { code: 'unavailable', message: 'forge-gitcode: unexpected GitCode diff response' }
    return unifiedDiff(files.body)
  }

  async compareBody(ref, base, head, signal) {
    const failure = this.client.hostFailure(ref.repository.host)
    if (failure !== undefined) return { ok: false, failure }
    checkedRef(ref)
    if (typeof base !== 'string' || base.length === 0 || typeof head !== 'string' || head.length === 0) {
      return { ok: false, failure: { code: 'unavailable', message: 'forge-gitcode: compare needs base and head commits' } }
    }
    const result = await this.client.restJson(ref.repository.host,
      `${apiRepoPath(ref.repository)}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`, signal)
    if (!result.ok) return result
    if (!isObject(result.body) || !Array.isArray(result.body.files)) {
      return { ok: false, failure: { code: 'unavailable', message: 'forge-gitcode: unexpected GitCode compare response' } }
    }
    if (result.body.truncated === true) {
      return { ok: false, failure: { code: 'too-large', message: 'forge-gitcode: GitCode returned a truncated comparison' } }
    }
    return result
  }

  async readHistoryCommits(ref, signal) {
    const view = await this.readPull(ref, signal)
    if (!view.ok) return view.failure
    const pr = view.body
    if (!isObject(pr) || !isObject(pr.head) || typeof pr.head.sha !== 'string') {
      return { code: 'unavailable', message: 'forge-gitcode: GitCode returned no head commit for the pull request' }
    }
    const listed = await this.listCommits(ref, signal)
    if (!listed.ok) return listed.failure
    const commits = []
    for (const commit of listed.commits) {
      if (!isObject(commit) || typeof commit.sha !== 'string' || commit.sha.length === 0) continue
      const info = isObject(commit.commit) ? commit.commit : null
      const author = info !== null && isObject(info.author) ? info.author : null
      const message = typeof commit.message === 'string' && commit.message.length > 0 ? commit.message
        : (info !== null && typeof info.message === 'string' ? info.message : '')
      const parents = isObject(commit.parents)
        ? (Array.isArray(commit.parents.shas) ? commit.parents.shas : (typeof commit.parents.sha === 'string' ? [commit.parents.sha] : []))
        : (Array.isArray(commit.parents) ? commit.parents.map(parent => isObject(parent) ? parent.sha : parent).filter(parent => typeof parent === 'string') : [])
      const authorName = author !== null && typeof author.name === 'string' ? author.name
        : (isObject(commit.author) && typeof commit.author.login === 'string' ? commit.author.login : null)
      const authoredAt = author !== null && typeof author.date === 'string' && author.date.length > 0 ? author.date
        : (isObject(commit.committer) && typeof commit.committer.date === 'string' ? commit.committer.date : new Date(0).toISOString())
      commits.push({
        sha: commit.sha,
        parent: typeof parents[0] === 'string' ? parents[0] : null,
        title: firstLine(message),
        author: authorName,
        authoredAt,
      })
    }
    commits.sort((left, right) => (Date.parse(left.authoredAt) || 0) - (Date.parse(right.authoredAt) || 0))
    return { headSha: pr.head.sha, commits, truncated: listed.truncated }
  }

  async compareCommits(ref, base, head, signal) {
    const compared = await this.compareBody(ref, base, head, signal)
    if (!compared.ok) return compared.failure
    return unifiedDiff(compared.body.files)
  }

  async mergeBase(ref, base, head, signal) {
    const compared = await this.compareBody(ref, base, head, signal)
    if (!compared.ok) return compared.failure
    const mergeBase = compared.body.merge_base_commit
    const sha = isObject(mergeBase) ? mergeBase.sha : (typeof mergeBase === 'string' ? mergeBase : null)
    return typeof sha === 'string' && sha.length > 0 ? sha
      : { code: 'unavailable', message: 'forge-gitcode: GitCode returned no merge base commit' }
  }

  async fileText(ref, commit, path, signal) {
    const failure = this.client.hostFailure(ref.repository.host)
    if (failure !== undefined) return failure
    checkedRef(ref)
    const relative = path.replace(/^\/+/, '')
    if (relative.length === 0) return { code: 'not-found', message: 'forge-gitcode: empty file path' }
    const result = await this.client.restJson(ref.repository.host,
      `${apiRepoPath(ref.repository)}/contents/${encodedPath(relative)}?ref=${encodeURIComponent(commit)}`, signal)
    if (!result.ok) return result.failure
    const body = result.body
    if (!isObject(body)) return { code: 'unavailable', message: 'forge-gitcode: unexpected GitCode contents response' }
    if (typeof body.content !== 'string') return { code: 'not-found', message: 'forge-gitcode: file has no content' }
    if (body.encoding === 'base64') {
      try {
        return Buffer.from(body.content.replace(/\s+/g, ''), 'base64').toString('utf8')
      } catch {
        return { code: 'unavailable', message: 'forge-gitcode: file content is not valid base64' }
      }
    }
    return body.content
  }

  fileUrl(ref, commit, path) {
    const { host, owner, name } = ref.repository
    return `https://${host}/${owner}/${name}/blob/${encodeURIComponent(commit)}/${encodedPath(path.replace(/^\/+/, ''))}`
  }

  actionFailureOfRead(failure) {
    return { code: failure.code === 'unauthenticated' ? 'unauthenticated' : 'failed', message: failure.message }
  }

  async markReady(ref, signal) {
    const written = await this.client.commandWrite(ref.repository.host,
      ['pr', 'ready', String(ref.number), '-R', this.client.repoSlug(ref), '--ready', '--yes', '--json'], signal)
    return written.ok ? undefined : written.failure
  }

  async changeState(ref, change, signal) {
    if (change === 'ready') return await this.markReady(ref, signal)
    let args
    if (change === 'draft') args = ['pr', 'ready', String(ref.number), '-R', this.client.repoSlug(ref), '--wip', '--yes', '--json']
    else if (change === 'close') args = ['pr', 'close', String(ref.number), '-R', this.client.repoSlug(ref), '--yes', '--json']
    else if (change === 'reopen') args = ['pr', 'reopen', String(ref.number), '-R', this.client.repoSlug(ref), '--yes', '--json']
    else return { code: 'failed', message: `forge-gitcode: unsupported state change ${String(change)}` }
    const written = await this.client.commandWrite(ref.repository.host, args, signal)
    return written.ok ? undefined : written.failure
  }

  async mergeRequest(ref, request, signal) {
    const failure = this.client.hostFailure(ref.repository.host)
    if (failure !== undefined) return { code: 'failed', message: failure.message }
    if (!MERGE_METHODS.includes(request.method)) return { code: 'failed', message: `forge-gitcode: unsupported merge method ${String(request.method)}` }
    const view = await this.readPull(ref, signal)
    if (!view.ok) return this.actionFailureOfRead(view.failure)
    const pr = view.body
    if (!isObject(pr) || !isObject(pr.head) || typeof pr.head.sha !== 'string') {
      return { code: 'failed', message: 'forge-gitcode: GitCode returned no head commit for the pull request' }
    }
    if (pr.head.sha !== request.headSha) return { code: 'stale', message: `forge-gitcode: pull request head moved to ${pr.head.sha}` }
    const written = await this.client.apiWrite(ref.repository.host,
      [`${prApiPath(ref)}/merge`, '--method', 'PUT', '--input', '-'], signal,
      JSON.stringify({ merge_method: request.method, sha: request.headSha }))
    if (written.ok) return undefined
    if (written.output !== undefined && statusOf(written.output) === 409) return { code: 'stale', message: written.failure.message }
    return written.failure
  }

  async listComments(ref, signal) {
    const failure = this.client.hostFailure(ref.repository.host)
    if (failure !== undefined) return { ok: false, failure }
    checkedRef(ref)
    const comments = []
    let truncated = false
    for (let page = 1; page <= 10; page += 1) {
      const result = await this.client.restJson(ref.repository.host,
        `${prApiPath(ref, '/comments')}?per_page=100&page=${page}`, signal)
      if (!result.ok) return { ok: false, failure: result.failure }
      if (!Array.isArray(result.body)) return { ok: false, failure: { code: 'unavailable', message: 'forge-gitcode: unexpected GitCode comments response' } }
      comments.push(...result.body)
      if (result.body.length < 100) break
      if (page === 10) truncated = true
    }
    return { ok: true, comments, truncated }
  }

  async listCommits(ref, signal) {
    const failure = this.client.hostFailure(ref.repository.host)
    if (failure !== undefined) return { ok: false, failure }
    checkedRef(ref)
    const max = this.options.maxCommits
    const perPage = Math.min(100, max)
    const commits = []
    let truncated = false
    for (let page = 1; commits.length < max; page += 1) {
      const result = await this.client.restJson(ref.repository.host,
        `${prApiPath(ref, '/commits')}?per_page=${perPage}&page=${page}`, signal)
      if (!result.ok) return { ok: false, failure: result.failure }
      if (!Array.isArray(result.body)) return { ok: false, failure: { code: 'unavailable', message: 'forge-gitcode: unexpected GitCode commits response' } }
      commits.push(...result.body)
      if (result.body.length < perPage) break
      if (commits.length > max) { truncated = true; break }
      if (page >= Math.ceil(max / perPage)) { truncated = commits.length >= max; break }
    }
    if (commits.length > max) commits.length = max
    return { ok: true, commits, truncated }
  }

  commentOf(comment, viewer) {
    if (!isObject(comment) || comment.id === undefined || comment.id === null) return undefined
    const author = authorOf(comment.user)
    const canEdit = viewer !== null && author !== null && author.login.toLowerCase() === viewer.toLowerCase()
    return {
      id: String(comment.id),
      author,
      body: typeof comment.body === 'string' ? comment.body : '',
      createdAt: typeof comment.created_at === 'string' ? comment.created_at : new Date().toISOString(),
      pending: false,
      url: null,
      viewerCanEdit: canEdit,
      viewerCanDelete: canEdit,
    }
  }

  async readReview(ref, headSha, signal) {
    const failure = this.client.hostFailure(ref.repository.host)
    if (failure !== undefined) return failure
    const view = await this.readPull(ref, signal)
    if (!view.ok) return view.failure
    const pr = view.body
    if (!isObject(pr) || !isObject(pr.head) || typeof pr.head.sha !== 'string') {
      return { code: 'unavailable', message: 'forge-gitcode: GitCode returned no head commit for the pull request' }
    }
    if (pr.head.sha !== headSha) return { code: 'stale', message: `forge-gitcode: pull request head moved to ${pr.head.sha}` }
    const [commentsResult, viewerLogin] = await Promise.all([this.listComments(ref, signal), this.client.viewerLogin(ref.repository.host, signal)])
    if (!commentsResult.ok) return commentsResult.failure
    const threads = []
    for (const comment of commentsResult.comments) {
      if (!isObject(comment)) continue
      const path = typeof comment.diff_file === 'string' ? comment.diff_file : ''
      const isInline = path.length > 0 || comment.comment_type === 'diff_comment' || comment.comment_type === 'discussion'
      if (!isInline || path.length === 0) continue
      const first = this.commentOf(comment, viewerLogin)
      if (first === undefined) continue
      const threadComments = [first]
      if (Array.isArray(comment.reply)) {
        for (const reply of comment.reply) {
          const mapped = this.commentOf(reply, viewerLogin)
          if (mapped !== undefined) threadComments.push(mapped)
        }
      }
      const line = diffPositionOf(comment.diff_position ?? comment.position)
      const anchor = line === undefined ? null : { commit: headSha, startLine: line, endLine: line }
      threads.push({
        id: typeof comment.discussion_id === 'string' && comment.discussion_id.length > 0 ? comment.discussion_id : String(comment.id),
        path,
        side: 'R',
        subject: line === undefined ? 'file' : 'line',
        current: line === undefined ? null : anchor,
        original: line === undefined ? null : anchor,
        diffHunk: null,
        resolved: comment.resolved === true,
        viewerCanReply: true,
        viewerCanResolve: true,
        comments: threadComments,
      })
    }
    const maxThreads = this.options.maxReviewThreads
    const truncated = commentsResult.truncated || threads.length > maxThreads
    return {
      headSha,
      viewer: viewerLogin,
      threads: truncated ? threads.slice(0, maxThreads) : threads,
      truncated,
      // GitCode publishes review comments immediately and has no pending-review object.
      // Keep reviewEvents populated so the existing review modal can submit a review through review.submit;
      // viewerCanReview stays false because review.write cannot stage pending comments.
      pendingReview: null,
      viewerCanReview: false,
      reviewEvents: REVIEW_EVENTS,
    }
  }

  writeResultOf(attempt) {
    if (attempt.ok) return { ok: true }
    return {
      ok: false,
      code: attempt.failure.code === 'unknown' ? 'unknown' : 'failed',
      message: attempt.failure.message,
    }
  }

  async checkReviewHead(ref, headSha, signal) {
    const view = await this.readPull(ref, signal)
    if (!view.ok) return { ok: false, result: { ok: false, code: 'failed', message: view.failure.message } }
    const pr = view.body
    if (!isObject(pr) || !isObject(pr.head) || typeof pr.head.sha !== 'string') {
      return { ok: false, result: { ok: false, code: 'failed', message: 'forge-gitcode: GitCode returned no head commit for the pull request' } }
    }
    if (pr.head.sha !== headSha) {
      return { ok: false, result: { ok: false, code: 'stale', message: `forge-gitcode: pull request head moved to ${pr.head.sha}` } }
    }
    return { ok: true }
  }

  async writeReview(ref, write, signal) {
    const failure = this.client.hostFailure(ref.repository.host)
    if (failure !== undefined) return { ok: false, code: 'failed', message: failure.message }
    checkedRef(ref)
    if (write.kind === 'add-pending' || write.kind === 'submit-pending' || write.kind === 'discard-pending') {
      return { ok: false, code: 'unsupported', message: 'GitCode publishes review comments immediately and has no pending review' }
    }
    if (write.kind === 'reply' && write.pending === true) {
      return { ok: false, code: 'unsupported', message: 'GitCode publishes replies immediately and has no pending review' }
    }
    const head = await this.checkReviewHead(ref, write.headSha, signal)
    if (!head.ok) return head.result
    const host = ref.repository.host
    let attempt
    if (write.kind === 'reply') {
      attempt = await this.client.apiWrite(host,
        [`${prApiPath(ref)}/discussions/${encodeURIComponent(write.thread)}/comments`, '--method', 'POST', '--input', '-'],
        signal, JSON.stringify({ body: write.body }))
    } else if (write.kind === 'resolve') {
      attempt = await this.client.apiWrite(host,
        [`${prApiPath(ref)}/comments/${encodeURIComponent(write.thread)}`, '--method', 'PUT', '--input', '-'],
        signal, JSON.stringify({ resolved: write.resolved }))
    } else if (write.kind === 'edit-comment') {
      attempt = await this.client.apiWrite(host,
        [`${apiRepoPath(ref.repository)}/pulls/comments/${encodeURIComponent(write.comment)}`, '--method', 'PATCH', '--input', '-'],
        signal, JSON.stringify({ body: write.body }))
    } else if (write.kind === 'delete-comment') {
      attempt = await this.client.apiWrite(host,
        [`${apiRepoPath(ref.repository)}/pulls/comments/${encodeURIComponent(write.comment)}`, '--method', 'DELETE'], signal)
    } else {
      return { ok: false, code: 'unsupported', message: `forge-gitcode: unsupported review write ${String(write.kind)}` }
    }
    return this.writeResultOf(attempt)
  }

  async submitLineComment(ref, comment, signal) {
    return await this.client.apiWrite(ref.repository.host,
      [`${prApiPath(ref)}/comments`, '--method', 'POST', '--input', '-'],
      signal, JSON.stringify({ body: comment.body, path: comment.path, position: comment.endLine }))
  }

  async submitConversationComment(ref, body, signal) {
    return await this.client.apiWrite(ref.repository.host,
      [`${prApiPath(ref)}/comments`, '--method', 'POST', '--input', '-'],
      signal, JSON.stringify({ body }))
  }

  submitFailure(attempt, messagePrefix = 'forge-gitcode') {
    return {
      ok: false,
      code: attempt.failure.code === 'unknown' ? 'unknown' : 'failed',
      message: `${messagePrefix}: ${attempt.failure.message}`,
    }
  }

  async submitReview(ref, request, signal) {
    const failure = this.client.hostFailure(ref.repository.host)
    if (failure !== undefined) return { ok: false, code: 'failed', message: failure.message }
    checkedRef(ref)
    const comments = request.kind === 'review' ? request.comments : [request.comment]
    for (const comment of comments) {
      if (!isObject(comment) || comment.side !== 'R' || comment.startLine !== comment.endLine
        || !Number.isSafeInteger(comment.endLine) || comment.endLine <= 0 || typeof comment.path !== 'string' || comment.path.length === 0) {
        return { ok: false, code: 'unsupported', message: 'GitCode inline comments support one positive new-side line, not ranges or old-side lines' }
      }
    }
    const head = await this.checkReviewHead(ref, request.headSha, signal)
    if (!head.ok) return head.result
    const url = canonicalChangeRequestUrl(ref)
    if (request.kind === 'comment') {
      const attempt = await this.submitLineComment(ref, request.comment, signal)
      if (!attempt.ok) return this.submitFailure(attempt)
      return { ok: true, url }
    }
    if (!REVIEW_EVENTS.includes(request.event)) return { ok: false, code: 'unsupported', message: `forge-gitcode: unsupported review event ${String(request.event)}` }
    let applied = 0
    let changed = false
    for (const comment of request.comments) {
      const attempt = await this.submitLineComment(ref, comment, signal)
      if (!attempt.ok) {
        const code = attempt.failure.code === 'unknown' || applied > 0 ? 'unknown' : 'failed'
        return { ok: false, code, message: `forge-gitcode: ${attempt.failure.message}` }
      }
      applied += 1
      changed = true
    }
    const body = typeof request.body === 'string' ? request.body.trim() : ''
    if (request.event === 'comment') {
      if (body.length === 0) {
        if (applied > 0) return { ok: true, url }
        return { ok: false, code: 'failed', message: 'forge-gitcode: a review comment needs a summary or an inline comment' }
      }
      const attempt = await this.submitConversationComment(ref, request.body, signal)
      if (!attempt.ok) return this.submitFailure(attempt)
      return { ok: true, url }
    }
    if (request.event === 'approve') {
      if (body.length > 0) {
        const comment = await this.submitConversationComment(ref, request.body, signal)
        if (!comment.ok) return this.submitFailure(comment)
        changed = true
      }
      const approved = await this.client.apiWrite(ref.repository.host,
        [`${prApiPath(ref)}/review`, '--method', 'POST', '--input', '-'], signal, JSON.stringify({ force: false }))
      if (!approved.ok) {
        if (changed) return { ok: false, code: 'unknown', message: `forge-gitcode: review content was posted but approval failed: ${approved.failure.message}` }
        return this.submitFailure(approved)
      }
      return { ok: true, url }
    }
    const requestBody = body.length > 0 ? `[REQUEST CHANGES] ${request.body}` : '[REQUEST CHANGES]'
    const attempt = await this.submitConversationComment(ref, requestBody, signal)
    if (!attempt.ok) return this.submitFailure(attempt)
    return { ok: true, url }
  }

  async readDescription(ref, signal) {
    const view = await this.readPull(ref, signal)
    if (!view.ok) return view.failure
    const pr = view.body
    if (!isObject(pr)) return { code: 'unavailable', message: 'forge-gitcode: unexpected GitCode pull request response' }
    const labels = Array.isArray(pr.labels)
      ? pr.labels.filter(label => isObject(label) && typeof label.name === 'string').map(label => ({ name: label.name, color: typeof label.color === 'string' ? label.color : null }))
      : []
    return {
      body: typeof pr.body === 'string' ? pr.body : (typeof pr.description === 'string' ? pr.description : ''),
      labels,
      labelsTruncated: false,
      images: {},
      imagesExpireAt: null,
      createdAt: typeof pr.created_at === 'string' ? pr.created_at : new Date().toISOString(),
    }
  }

  async readActivity(ref, signal) {
    const view = await this.readPull(ref, signal)
    if (!view.ok) return view.failure
    const pr = view.body
    if (!isObject(pr)) return { code: 'unavailable', message: 'forge-gitcode: unexpected GitCode pull request response' }
    const [commentsResult, commitsResult] = await Promise.all([this.listComments(ref, signal), this.listCommits(ref, signal)])
    if (!commentsResult.ok) return commentsResult.failure
    if (!commitsResult.ok) return commitsResult.failure
    const items = []
    const pushComment = (comment) => {
      if (!isObject(comment) || typeof comment.created_at !== 'string') return
      const actor = authorOf(comment.user)
      items.push({ at: comment.created_at, actor, kind: 'comment', body: typeof comment.body === 'string' ? comment.body : '', url: null })
    }
    for (const comment of commentsResult.comments) {
      if (!isObject(comment)) continue
      const path = typeof comment.diff_file === 'string' ? comment.diff_file : ''
      const isInline = path.length > 0 || comment.comment_type === 'diff_comment' || comment.comment_type === 'discussion'
      if (isInline) continue
      pushComment(comment)
      if (Array.isArray(comment.reply)) for (const reply of comment.reply) pushComment(reply)
    }
    for (const commit of commitsResult.commits) {
      if (!isObject(commit)) continue
      const info = isObject(commit.commit) ? commit.commit : null
      const author = isObject(info) && isObject(info.author) ? info.author : null
      const at = author !== null && typeof author.date === 'string' ? author.date : null
      if (at === null) continue
      const actor = authorOf(commit.author) ?? (author !== null && typeof author.name === 'string'
        ? { login: author.name, avatarUrl: null, bot: false } : null)
      const message = typeof commit.message === 'string' ? commit.message
        : (info !== null && typeof info.message === 'string' ? info.message : '')
      items.push({ at, actor, kind: 'commit', sha: typeof commit.sha === 'string' ? commit.sha : '', title: firstLine(message) })
    }
    const state = normalizeState(pr)
    if (state === 'merged') {
      const at = typeof pr.merged_at === 'string' && pr.merged_at.length > 0 ? pr.merged_at : pr.closed_at
      if (typeof at === 'string' && at.length > 0) items.push({ at, actor: null, kind: 'merged' })
    } else if (state === 'closed' && typeof pr.closed_at === 'string' && pr.closed_at.length > 0) {
      items.push({ at: pr.closed_at, actor: null, kind: 'closed' })
    }
    items.sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0))
    return {
      items,
      truncated: commentsResult.truncated || commitsResult.truncated,
      viewerCanComment: true,
    }
  }

  async addComment(ref, body, signal) {
    const failure = this.client.hostFailure(ref.repository.host)
    if (failure !== undefined) return { code: 'failed', message: failure.message }
    checkedRef(ref)
    const attempt = await this.submitConversationComment(ref, body, signal)
    return attempt.ok ? undefined : attempt.failure
  }

  async enrichViewerItem(item, host, viewer, signal) {
    const result = await this.client.restJson(host, prApiPath(item.ref), signal)
    if (!result.ok || !isObject(result.body)) return item
    const detail = result.body
    const reviewers = reviewersOf(detail, detail)
    const viewerEntry = viewer !== '' && Array.isArray(detail.approval_reviewers)
      ? detail.approval_reviewers.find(entry => isObject(entry) && typeof entry.login === 'string' && entry.login.toLowerCase() === viewer.toLowerCase())
      : undefined
    const verdict = verdictOf(viewerEntry)
    return {
      ...item,
      reviewDecision: reviewDecisionOf(reviewers),
      viewerReview: verdict === null ? null : { verdict, reviewedSha: null },
    }
  }

  async enrichViewerItems(items, host, viewer, signal) {
    if (items.length === 0) return items
    const output = new Array(items.length)
    let next = 0
    const workers = Array.from({ length: Math.min(4, items.length) }, async () => {
      for (;;) {
        const index = next
        next += 1
        if (index >= items.length) return
        try {
          output[index] = await this.enrichViewerItem(items[index], host, viewer, signal)
        } catch (error) {
          if (signal?.aborted) throw signal.reason
          output[index] = items[index]
        }
      }
    })
    await Promise.all(workers)
    return output
  }

  async fetchViewerData(query, signal, options = {}) {
    const host = typeof query.host === 'string' ? query.host.toLowerCase() : ''
    const failure = this.client.hostFailure(host)
    if (failure !== undefined) return { ok: false, failure }
    if (!this.viewer.filters.has(query.filter)) {
      return { ok: false, failure: { code: 'unsupported', message: `forge-gitcode: viewer list ${String(query.filter)} is not supported` } }
    }
    if (!['open', 'closed', 'merged'].includes(query.state)) {
      return { ok: false, failure: { code: 'unsupported', message: `forge-gitcode: viewer state ${String(query.state)} is not supported` } }
    }
    if (!['updated', 'newest', 'oldest'].includes(query.order)) {
      return { ok: false, failure: { code: 'unsupported', message: `forge-gitcode: viewer order ${String(query.order)} is not supported` } }
    }
    if (query.filter === 'involved') {
      return { ok: false, failure: { code: 'unsupported', message: 'forge-gitcode: viewer list involved is not supported' } }
    }
    const scopes = query.filter === 'authored' ? ['created_by_me']
      : query.filter === 'review-requested' ? ['need_my_review', 'need_my_approve'] : []
    if (scopes.length === 0) return { ok: false, failure: { code: 'unsupported', message: `forge-gitcode: viewer list ${String(query.filter)} is not supported` } }
    const sort = query.order === 'updated' ? 'updated' : 'created'
    const direction = query.order === 'oldest' ? 'asc' : 'desc'
    const limit = Math.min(Math.max(1, Number(query.limit) || this.options.maxViewerItems), this.options.maxViewerItems)
    const hasFilter = query.repository !== null || query.author !== null
    const maxPages = hasFilter ? 5 : 2
    const rows = []
    const seen = new Set()
    const targetOwner = query.repository?.owner?.toLowerCase()
    const targetName = query.repository?.name?.toLowerCase()
    const wantedAuthor = query.author?.toLowerCase()
    for (const scope of scopes) {
      for (let page = 1; page <= maxPages; page += 1) {
        const result = await this.client.restJson(host,
          `user/pulls?scope=${encodeURIComponent(scope)}&state=${encodeURIComponent(query.state)}&sort=${sort}&direction=${direction}&per_page=100&page=${page}`, signal)
        if (!result.ok) return { ok: false, failure: result.failure }
        if (!Array.isArray(result.body)) return { ok: false, failure: { code: 'unavailable', message: 'forge-gitcode: unexpected GitCode user pulls response' } }
        for (const row of result.body) {
          if (!isObject(row)) continue
          const rawUrl = typeof row.html_url === 'string' ? row.html_url : (typeof row.web_url === 'string' ? row.web_url : '')
          const ref = parseChangeRequestUrl(rawUrl)
          if (ref === undefined) continue
          const key = `${ref.host}/${ref.owner}/${ref.name}#${ref.number}`.toLowerCase()
          if (seen.has(key)) continue
          const state = normalizeState(row)
          if (state !== query.state) continue
          if (targetOwner !== undefined && ref.owner.toLowerCase() !== targetOwner) continue
          if (targetName !== undefined && ref.name.toLowerCase() !== targetName) continue
          if (wantedAuthor !== undefined && String(row.user?.login ?? '').toLowerCase() !== wantedAuthor) continue
          seen.add(key)
          rows.push({ row, ref })
        }
        if (result.body.length < 100 || rows.length >= this.options.maxViewerItems) break
      }
      if (rows.length >= this.options.maxViewerItems) break
    }
    const timeOf = (entry) => {
      const stamp = query.order === 'updated' ? entry.row.updated_at : entry.row.created_at
      return typeof stamp === 'string' ? (Date.parse(stamp) || 0) : 0
    }
    rows.sort((a, b) => query.order === 'oldest' ? timeOf(a) - timeOf(b) : timeOf(b) - timeOf(a))
    const viewer = await this.client.viewerLogin(host, signal)
    const basic = rows.slice(0, limit).map(({ row, ref }) => viewerSummaryOf(row, { repository: repositoryOf(ref), number: ref.number }, query.filter))
    const items = options.enrich === false ? basic : await this.enrichViewerItems(basic, host, viewer ?? '', signal)
    return { ok: true, viewer: viewer ?? '', items, total: rows.length }
  }

  async listViewer(query, signal) {
    const result = await this.fetchViewerData(query, signal)
    return result.ok ? { viewer: result.viewer, items: result.items, total: result.total } : result.failure
  }

  async countViewer(host, signal) {
    const failure = this.client.hostFailure(host)
    if (failure !== undefined) return { code: 'unsupported', message: failure.message }
    const counts = new Map()
    for (const filter of this.viewer.filters) {
      const result = await this.fetchViewerData({
        host, filter, repository: null, limit: this.options.maxViewerItems, state: 'open', order: 'updated', author: null,
      }, signal, { enrich: false })
      if (!result.ok) return result.failure
      counts.set(filter, result.total)
    }
    return counts
  }
}
