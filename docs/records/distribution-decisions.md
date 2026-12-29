# Distribution decisions

Why the current way of confirming a release and the current channels were chosen, with the measurements they rest on. What must be satisfied is owned by [Release](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/requirements/release.md), and the stages and the present state of the channels by [Distribution architecture](https://github.com/Liplus-Project/github-webhook-mcp/blob/main/docs/system/distribution-architecture.md); this page holds no requirements. When a decision changes, this page is rewritten in the same change.

Measurements written with a date or version are the values of that time. Nothing has been rechecked since, except where it says "rechecked".

## Confirming delivery

- **The registry returning the new version is not the mark of completion.** On 2026-08-03, right after v0.11.9 was published, the registry returned 0.11.9 while the running client was still on 0.11.8. It moved to 0.11.9 when Claude Desktop was restarted. The configuration said `@latest` ([#247](https://github.com/Liplus-Project/github-webhook-mcp/issues/247)).
- **`npm view` is given `--prefer-online`.** At the same time, `npm view` without it returned 0.11.8, and with it 0.11.9. It can be misread as a failed publish.

## The bridge's version

- **`package.json` is read statically through a JSON import.** Some consumers ship the bridge bundled into one file. A run-time `require("../package.json")` cannot be resolved there, because no `package.json` sits next to the bundle ([#310](https://github.com/Liplus-Project/github-webhook-mcp/issues/310)).

## MCP Community Registry

- **Not listed for now.** A human decided this on 2026-12-22. The entry was still at 0.8.2 while npm had moved on to 0.12.6. No registration step is added to the release workflow either ([#325](https://github.com/Liplus-Project/github-webhook-mcp/issues/325)).
- **It was hidden, not erased.** `mcp-publisher status --status deleted --all-versions io.github.Liplus-Project/github-webhook-mcp` hides it, and `--status active` brings it back. An interactive login could not handle the organization's namespace, so it was run with the OIDC of GitHub Actions. Bringing it back takes the same form.
