# Agent instructions for hearth-mail

These instructions apply to every coding agent working in this repository, on any provider.

## Track work in GitHub Issues, not Linear

Since December 15, 2026, Hearth Mail work is tracked in GitHub Issues on `gu-xie/hearth-mail`.
This overrides any global instruction to track work in Linear.

- Do not use the Linear MCP for this repository. Do not create, update, or comment on Linear HEA issues.
- Find the issue for your task with `gh issue list --repo gu-xie/hearth-mail` or `gh issue view <N> --repo gu-xie/hearth-mail`. If no issue covers the work, create one with `gh issue create`.
- Post progress as comments on the issue with `gh issue comment <N> --repo gu-xie/hearth-mail --body "..."`, for example when work starts, when the PR opens (include the PR link), and when CI passes or fails.
- Put `Closes #<N>` in the pull request body so the issue closes when the PR merges.
- Open the PR with your own pull request tools, and end the PR body with `Requested by Gu Xie`.
- Never add AI co-author trailers or "generated with" lines to commits or PRs.
- Old Linear keys such as `HEA-65` map to GitHub issue numbers. For example, HEA-65 is #28, HEA-66 is #30, and HEA-67 is #96. Look up the GitHub issue rather than the Linear key.
