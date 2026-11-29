# CLAUDE.md

MCP server exposing Microsoft Dataverse (Dynamics 365) to Claude over stdio.
Published to npm as `@rededis/dataverse-mcp-server`.

## Public repository

This repository is public. Everything posted to GitHub — issues, PR descriptions, review comments, thread replies, commit messages — is readable by anyone and stays indexed after deletion. Never put Dataverse data there: record contents, org or environment URLs, tenant and client IDs, user names, emails or IDs, names of tables and records from a real org, tokens, log excerpts with any of these. Write "a test table in the dev org", "a contact", "the application user" instead. Check drafts for this before publishing them. Write everything posted to GitHub in English, the language of this repository.

## Pull request review comments

These rules apply to reviews in `rededis/dataverse-mcp-server`. Reviewers and the PR author use the same account, so the source must be clear.

- Start the body of every review comment with `Reviewer session (<skill or model>)`, followed by a blank line and the finding.
- Never start a comment with `Fixed in`, `Not fixing:`, or `Moved to`: these are reserved for the PR author's decisions.
- Do not reply in others' threads or resolve threads.
- Put one finding per inline comment on a line in the diff of the current HEAD. Submit all findings together as a review using `POST /repos/<repo>/pulls/<pr>/reviews`, with `event` set to `COMMENT` and `commit_id` set to the reviewed SHA.
- Before submitting, read existing open threads and reviews, including CodeRabbit's, and do not duplicate their findings. If a finding adds to an existing one, say so.
- Begin each finding with its priority: `[P1]`, `[P2]`, or `[P3]`. State explicitly when it has not been verified against a live Dataverse environment.
- Write in English and follow the public repository rules above: never include Dataverse data.

## Tool descriptions

A tool's description and its fields' `.describe()` texts are the contract the agent reads. When you change what a tool does, rewrite every text that describes it in the same change: its description, its fields, other tools' descriptions that name it (`grep -rn '<tool_name>' src/tools`) and its line in the README table. A sentence that describes a limitation an open issue will remove carries a `// Remove … when #NN lands.` comment above it; the change that closes #NN deletes the sentence.

Name a tool that reads the definition of a table or a column with `metadata`, not `schema`: `get_entity_metadata`, `get_attribute_metadata`. `list_entities`, `list_entity_keys` and `get_picklist_options` keep their names, and "Schema" stays the name of the schema-changing tools' README section and module.

## Changelogs

Two changelogs, two version lines (ADR-0001 §13): `CHANGELOG.md` for the npm package (stdio), `CHANGELOG-server.md` for the HTTP server image. A change only the server has (`src/server/`, roles and `actAs`, the audit log, what only server tool groups register) goes in `CHANGELOG-server.md`. A change both variants see (a tool's behaviour or description) goes in both, each in its variant's terms.

## Agent skills

### Issue tracker

GitHub Issues in `rededis/dataverse-mcp-server`, via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

The five canonical roles, each label named after its role. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `CONTEXT.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.
