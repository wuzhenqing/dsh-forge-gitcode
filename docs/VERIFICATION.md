# UI verification

This document records the first real UI verification of the published GitCode plugin. The session ran on macOS with DeepSeek Harness Desktop `0.4.1-alpha.1`, GitCode CLI `0.19.0`, and `@wuzhenqing/dsh-forge-gitcode@0.1.0` installed from npm.

## Automated checks

- `node --test` passed all 10 unit tests.
- The GitHub Actions workflow for the repository passed.
- `node scripts/live-check.mjs` passed against public repository `atomgit-cli/cli` pull request `#660`: readiness, status snapshot, diff, file text and URL, description, activity, review read, branch lookup, viewer list, and viewer counts.

## Plugins page

The plugin appeared in the Plugins inventory as **GitCode change requests** at version `v0.1.0`, with its original icon and English description. The detail page reported **Up to date**, package name `@wuzhenqing/dsh-forge-gitcode`, and code source `@wuzhenqing/dsh-forge-gitcode@0.1.0`.

![Plugins page](evidence/plugins-page.webp)

The README fallback rendered correctly. GitHub alert markers such as `[!NOTE]` and `[!IMPORTANT]` appear as plain text in the DSH plugin detail page because the DSH Markdown renderer does not interpret GitHub alert syntax; the same README renders them as alerts on GitHub.

## Code Review page

The **Review requested** list loaded 102 entries from the configured providers. GitCode repositories appeared in the list, including `cann/asnumpy` pull requests `#372`, `#371`, and `#370`, and `cann/pyasc` pull requests `#338` and `#369`.

![Code Review list](evidence/code-review-list.webp)

Opening GitCode pull request `cann/asnumpy#370` loaded the real pull request into the standard DSH review page. The summary showed the title, labels, branch information, reviewer list, linked issue `#177`, description, and comment activity. The header exposed the compact **Open** action for the GitCode URL.

![GitCode pull request summary](evidence/code-review-pr-summary.webp)

The **Changes** tab loaded the GitCode diff and file tree for `bindings/python/module.cpp`, with the expected `+20 -7` counts, viewed-file controls, and the **Submit review** action.

![GitCode pull request changes](evidence/code-review-diff.webp)

The Open action was clicked. The browser destination could not be captured because the Computer Use approval request for Google Chrome timed out; the canonical target `https://gitcode.com/cann/asnumpy/merge_requests/370` is produced by `provider.changeRequestUrl` and covered by unit and live checks.

## Observations

- The GitLab provider reported that `glab` was not installed in this environment. That message is unrelated to the GitCode provider and did not prevent the GitCode lists and pull request from loading.
- The Checks section reads **No checks**. This matches the documented limitation that the plugin does not read GitCode Actions pipeline results.
- The review list and detail showed GitCode reviewers as awaiting review and correctly rendered the linked issue count.

## Provider follow-up verification

After the `0.1.1` UI verification, the provider was extended with GitCode Actions checks, pull-request commit history, commit comparison, and merge-base lookup. The enhanced `scripts/live-check.mjs` passed against `atomgit-cli/cli#660`: status returned one `CI` check with `checksRollup: success`; history returned 8 commits with the oldest first; comparison produced a unified patch; and merge-base lookup returned the expected commit.

Pull-request labels were rechecked on `cann/asnumpy#370` and returned `cann-cla/yes` and `ci-pipeline-passed` with their colors. Label display in the review detail is supported. Labels in the Code Review home list, label filtering, and label add/remove actions require a shared UI and forge-contract extension beyond the provider-only plugin.

## Not covered

- Write operations (merge, ready/draft, close/reopen, comments, and review submission) were not executed against public pull requests.
- Custom GitCode hosts, missing-CLI readiness, and unauthenticated states were not exercised in the running UI; they remain covered by provider code and readiness mappings.
