# Distribution architecture

The stages from what is built to what reaches users, and where it is distributed. What a release must satisfy is in [Release](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/release.md); the reasons are in [Distribution decisions](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/records/distribution-decisions.md).

## CI

It runs on push to `main` and on pull requests to `main` (`.github/workflows/ci.yml`).

| Job | Content |
|---|---|
| `test` | Syntax check of the bridge; tests of the bridge and of the release scripts; type check, dry-run deploy and tests of the Worker |
| `package` | Checks that the versions agree, builds the MCPB and the npm tarball, and keeps them as an artifact |
| `CI` | The gate. Fails unless both `test` and `package` succeeded |

The Worker's tests load the bridge's `remote-client.js`, so `test` also installs the bridge's dependencies.

## Until it reaches users

```text
merge -> acceptance (real-device check of the CI packages) -> release workflow (npm publish -> release publish) -> registry latest changes
      -> the user restarts the MCP client -> npx resolves the new version -> it reaches the user
```

- The last two stages are outside the workflow and cannot be driven from this repository.
- npx decides the version only when a process starts. Even with `@latest` in the configuration, a running process keeps the version it started with.
- So the registry returning the new version is not taken as evidence that it was delivered. A release that changes tool definitions takes effect only once the user's process restarts.
- Use `--prefer-online` when looking at the registry. The npm CLI caches metadata and may return the old version right after publishing.

```bash
npm view github-webhook-mcp version --prefer-online
```

What npx caches and how is outside this repository's control. What can be stated is that a restart is needed, and the check above.

The Worker is deployed apart from releases. When the form of sign-in changes, the bridge goes out first and the Worker after it: a new bridge can sign in with an old Worker, but an old bridge cannot start a new sign-in with a new Worker.

## Where it is distributed

| Channel | Use | Status | What it needs |
|---|---|---|---|
| GitHub Release | The MCPB to install in Claude Desktop | Running | Attached by the release workflow |
| npm | Run with `npx` from Claude Code, Codex and others | Running. `latest` on 2026-12-30 is 0.12.7 | Published by the release workflow |
| Anthropic Connectors Directory (local) | Distributing the MCPB for Claude Desktop | Submitted on 2026-04-02; no result is recorded. The directory no longer accepts an MCPB | A local server is submitted inside a plugin |
| Anthropic Connectors Directory (remote) | Distributing a remote MCP server | Not submitted (as recorded on 2026-04-05) | HTTPS, OAuth 2.0, and on every tool a `title` and either `readOnlyHint` or `destructiveHint` |
| MCP Community Registry | A list for being found | Not listed. 0.8.2 was registered on 2026-04-02 and hidden on 2026-12-22 | `mcp-server/server.json`, `mcpName` in `mcp-server/package.json`, and registration with `mcp-publisher`. Not part of the release workflow |

- Where to submit to the directory, and its requirements, are in [Submit a connector to the directory](https://claude.com/docs/connectors/building/submission). The needs above were rechecked on 2026-12-30.
- That a search of the Community Registry does not show it was checked on the same day.
- The history of the submission is in [#175](https://github.com/Liplus-Project/github-webhook-mcp/issues/175), and of the registration in [#136](https://github.com/Liplus-Project/github-webhook-mcp/issues/136).
