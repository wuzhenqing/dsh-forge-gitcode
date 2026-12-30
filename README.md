# GitCode change requests for DeepSeek Harness

This repository contains a community plugin for DeepSeek Harness (DSH) that adds GitCode pull requests to the Code Review page. It follows the same forge-provider contract and UI entry points as the built-in GitHub provider, and uses the local GitCode CLI (`gitcode`, also available as `gc`) for authentication and API access.

> [!NOTE]
> This is a community plugin and is not part of the official DeepSeek Harness repository. It is published on npm as `@wuzhenqing/dsh-forge-gitcode`.

## Requirements

> [!IMPORTANT]
> Install the GitCode CLI and sign in before enabling the plugin. The plugin does not forward `GC_TOKEN` or `GITCODE_TOKEN` to child processes, so the CLI must have a stored login created with `gitcode auth login`.

1. Enable the **Change requests & worktrees** bundle in DSH so the Code Review page is available.
2. Install GitCode CLI 0.19.0 or newer:

   ```bash
   npx -y atomgit-cli@latest install
   gitcode version
   ```

   Homebrew is also supported: `brew install atomgit-cli/homebrew-tap/gc`.
3. Sign in with the CLI's credential store:

   ```bash
   gitcode auth login
   gitcode auth status --json
   ```

## Installation

Install the published package through the DSH plugin CLI:

```bash
dsh plugin --profile <profile> add @wuzhenqing/dsh-forge-gitcode
```

You can also add `@wuzhenqing/dsh-forge-gitcode` through **Plugins → Add plugin**, then enable **GitCode change requests**. For development, clone the repository and add the checkout directory through the same dialog:

```bash
git clone https://github.com/wuzhenqing/dsh-forge-gitcode.git
dsh plugin --profile <profile> add /absolute/path/to/dsh-forge-gitcode
```

## Usage

Open a GitCode pull request such as `https://gitcode.com/owner/repo/merge_requests/123`, or bind one from a Session with `gitcode pr view 123 -R owner/repo`, `gitcode pr create ...`, or `git push`. The plugin contributes the **Open on GitCode** link, the pull-request status card, diffs, file reads, descriptions, conversation comments, commit activity, review threads, unresolved-thread counts, and linked issues.

The Code Review page lists GitCode pull requests under **Created by me** and **Review requested**. The provider also supports merge, ready/draft, close/reopen, conversation and inline comments, reviews, thread replies, and resolve/unresolve. Pull-request labels are read with their names and colors and displayed in the review detail header. GitCode Actions workflow runs for the current head commit populate the status card check list, and PR commit history and commit-to-commit comparison are available through the code history contract.

## Configuration

The defaults work without additional configuration. To change the CLI executable, add a self-managed GitCode host, or adjust limits, add a `config` block to the `forge-gitcode` row in the profile's `cordis.patch.yml`:

```yaml
- id: forge-gitcode
  name: '@wuzhenqing/dsh-forge-gitcode'
  config:
    gitcodeCommand: gitcode
    hosts: [gitcode.com]
    timeoutMs: 30000
    maxOutputBytes: 8388608
    maxReviewThreads: 1000
    snapshotBatchSize: 8
    briefBatchSize: 25
    maxCommits: 250
    maxViewerItems: 50
```

Sign in to each custom host first with `gitcode auth login --hostname <host>`. Reload or recompose the profile after changing this configuration.

## Verification

The `0.1.0` UI verification was performed against the installed npm package in DeepSeek Harness Desktop. It covered the Plugins page, the Code Review lists, a GitCode pull request summary, its linked issue, and its diff. The complete results and screenshots are recorded in [docs/VERIFICATION.md](https://github.com/wuzhenqing/dsh-forge-gitcode/blob/main/docs/VERIFICATION.md).

## Known limitations

> [!WARNING]
> GitCode does not provide every capability that GitHub's API exposes. The plugin uses the existing DSH contract to degrade unsupported features instead of simulating success.

- GitCode has no GitHub-style pending review. Inline comments and replies publish immediately, and pending-review operations in `review.write` return `unsupported`. The existing review dialog still submits comments, approvals, and request-changes reviews through `review.submit`.
- GitCode implements request-changes as a conversation comment prefixed with `[REQUEST CHANGES]`, not as a native review event.
- Review threads cover comments with a file path. General conversation comments appear in the activity section.
- The Code Review home page provides **Created by me** and **Review requested**. GitCode has no reliable equivalent of the "involved" list.
- Status checks come from GitCode Actions workflow runs for the current head commit; individual job details are not fetched, and check reruns are not supported. Auto-merge, branch updates, and review requests are also not supported.
- Merge and state controls are gated on a best-effort basis using GitCode's `mergeable_state` flags. GitCode does not expose one viewer permission for editing, closing, or reopening, so the host may still refuse an offered control.
- Viewed marks stay local in DSH. The plugin does not keep cross-device viewed state.
- The existing DSH client's platform glyphs and host settings pages only recognize GitHub and GitLab. GitCode uses the generic external-link glyph, and the in-app settings button cannot display GitCode hosts; configure hosts through `config.hosts`.
- Plain web file links and non-numeric pull-request references are not auto-recognized. Use standard pull-request links or `gitcode pr` commands.

### Label capabilities

- Viewing labels in the pull-request detail is supported through `ChangeRequestDescription.labels`; names and colors come from GitCode.
- Labels in the Code Review home list, label filtering, and label add/remove actions are not available in the current forge provider contract. The shared DSH UI exposes no slot or action for them, and the official GitHub provider has the same provider-level limitation.


## Related community projects

Other open-source projects also explore GitCode support for DSH. This plugin focuses on a GitCode CLI-backed forge provider that mirrors the built-in GitHub provider.

- [cosmoliu2002/dsh-forge-gitcode](https://github.com/cosmoliu2002/dsh-forge-gitcode) provides a token-based GitCode forge provider.
- [phyloong/dsh-forge-gitcode](https://github.com/phyloong/dsh-forge-gitcode) provides an AtomGit CLI-based GitCode forge provider.
- [franckLRH/dsh-gitcode-pr-review](https://github.com/franckLRH/dsh-gitcode-pr-review) provides a separate AI-assisted GitCode PR review workbench.

## Development

The plugin has no runtime package dependencies. Run the offline tests with Node.js 24 or newer:

```bash
node --test
```

The optional live check uses the local GitCode CLI against public repository `atomgit-cli/cli` and supports `GITCODE_REPO` and `GITCODE_PR` overrides:

```bash
node scripts/live-check.mjs
```

GitHub Actions runs the syntax check and unit tests. Live checks are not part of CI because they require a signed-in local GitCode CLI.

## License

MIT. See [LICENSE](LICENSE).
