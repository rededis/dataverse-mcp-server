# Changelog: HTTP server image

All notable changes to the HTTP server image `ghcr.io/rededis/dataverse-mcp-server-http`
are documented in this file. It has its own version line, released with
`server-v*` tags (ADR-0001 §13); the npm package's changes are in
[CHANGELOG.md](CHANGELOG.md).

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
A `server-vX.Y.Z` tag needs a `## [X.Y.Z]` section here; a pre-release
`server-vX.Y.Z-rc.N` needs `## [X.Y.Z]` or `## [Unreleased]`.

## [Unreleased]

### Added

- The MCP server for Microsoft Dataverse over Streamable HTTP (MCP 2026-07-28), for remote agents: the metadata-read, data-read, data-write, actions and functions tool groups, without the development tools (#76).
- Access with bearer tokens listed by their SHA-256 in a JSON config file (#76).
- Roles in the config file: which tool groups a token may use, which entity sets it may create, update or delete in, which actions and functions it may call, and which Dataverse user it acts on behalf of (#77).
- The image: one esbuild bundle on distroless Node 24, non-root (uid 65532), for `linux/amd64` and `linux/arm64`, with the licence texts of the bundled packages (#79, #96).
- An audit log on stdout: one JSON line (`"type":"audit"`) per tool call, with the token, role, `actAs`, the JSON-RPC id, the proxy's `X-Request-Id`, the names the call used, how it ended, the record count and the Dataverse requests, throttling and retries it caused; and a line per refused token, refused `Origin` and call to a tool the role does not have. It records no content: no filters, bodies, parameter values, records or Dataverse error text (ADR-0001 §12, #78).
- The `documents-download` tool group with `download_record_document`: for a record with a SharePoint folder, it returns a `resource_link` to one file of that folder, and `resources/read` on the link returns the file as one base64 blob with progress notifications, writing nothing to disk. Both read the record as the caller first and refuse a path into the folder of another record nested in this one's; Graph is used read-only with the server's app registration, and SharePoint's own permissions are not applied. The size limit is `documents.maxBytes` in the config file (default 25 MiB, at most 256 MiB); `documents.maxBytesInFlight` bounds the bytes all reads at once may hold (default four times `maxBytes`), and a read beyond it is refused. The read writes an audit line of its own (`resource: "record-document"`), and the file's path is logged only as a fingerprint (#94).
- `DATAVERSE_AUDIT_KEY` (optional, at least 32 characters): the key of the HMAC in the fingerprint the audit log writes for a value refused for its shape. Without it the fingerprint has only a length and flags (#78).
- `query_records` reads a result longer than one page through a cursor: a call whose result has more rows returns `"more": true` and a `cursor`, and a call with the same `entity_set` and only that cursor returns the next page, until `"more"` is `false`. The cursor carries Dataverse's next link without the org URL and is signed with `DATAVERSE_CURSOR_KEY`; a cursor the server did not issue, one changed in any way, or one that leaves the call's entity set is refused before any request. The new `page_size` field sets the rows per page; a call that names neither `page_size` nor `top` gets `DATAVERSE_DEFAULT_PAGE_SIZE` rows per page (default 50). `top` keeps capping the whole result, with no cursor; when exactly `top` records come back, `"more"` is `"unknown"`. `top` and `page_size` together, or `cursor` with any query option, are refused (#193).
- `DATAVERSE_DEFAULT_PAGE_SIZE` (default 50) and `DATAVERSE_MAX_PAGE_SIZE` (default 200), optional, whole numbers from 1 to 5000: the page size of a `query_records` call that names neither `top` nor `page_size`, and the largest `top` or `page_size` a call may name. A larger `top` or `page_size` is refused, not cut; a default above the maximum stops the server at startup (#193).
- `DATAVERSE_CURSOR_KEY` (required, at least 32 characters, e.g. from `openssl rand -hex 32`): the key that signs `query_records` cursors. Without it, or with a shorter one, the server does not start. Cursors survive a restart and are taken by every instance with the same key; changing the key turns cursors already issued into errors, and the agent starts the query again (#193).
- The audit line of `query_records` has `pageSize`, `chain` (the same on every page of one listing) and `page`; the cursor is never logged (ADR-0001 §12, #193).
- The `documents-read` tool group, with `list_record_documents`: the files in a record's SharePoint folder, at most 100, most recently modified first. A role grants the group on its own, without a list of entity sets; the entity set must exist, as for the other data tools. The record is read before its documents, as the token's `actAs` user when it has one, so a caller sees no more documents than records it may read, except for the folders of related records nested in the record's folder (#202). The group comes last in the tool list, so the order of the other tools does not change. The audit line counts the files listed as its records, and keeps the status and code of an error from Dataverse. Reading SharePoint documents through the Dataverse API needs a one-time admin setup, described in the README (#200).

### Changed

- **BREAKING:** `query_records` returns an object, `{"records": [...], "more": true | false | "unknown", "cursor": "..."}`, instead of a JSON array of records, also when the result fits in one page. Before, only the first page came back, up to 5000 rows, and nothing said that more existed (#193).
- The `query_records` description says how to read the next page, that with one level of `expand` an expanded collection is not paged (up to 5000 related rows per record) and is bounded with `$top` inside `expand`, and that with a nested `expand` only `$select` and `$filter` are allowed inside it and, without `top`, every expanded collection is cut to the page size and cannot be continued; the sentence saying that only one page comes back is gone (#193).
- The descriptions of `query_records`, `get_record`, `create_record`, `update_record`, `delete_record`, `list_entities` and `get_picklist_options` say what the tool changes or that it only reads, what it returns, its typical errors and which tool to use instead where one fits; the `prefix` field of `list_entities` says an empty string disables the default filter (#192).
- The `query_records` description says that a filter with too many conditions across relationships is an error, and to use `Microsoft.Dynamics.CRM.In(...)` for a long list of ids (#47).
- The startup and shutdown messages are written to stderr; stdout carries only audit lines (#78).
- `@modelcontextprotocol/server` 2.4 instead of 2.3 (#119).

### Security

- `zod` 4.6.7 and `@hono/node-server` 2.1.5, which fix [GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5) and [GHSA-rmxm-3fg6-px4f](https://github.com/advisories/GHSA-rmxm-3fg6-px4f); `server-v0.1.0-rc.1` and `rc.2` carry the affected versions (#119).
- `@hono/node-server` 2.1.9 and `hono` 4.13.19, which fix [GHSA-jpvv-r467-5p4w](https://github.com/advisories/GHSA-jpvv-r467-5p4w) and [GHSA-qv5m-9pm6-hqp3](https://github.com/advisories/GHSA-qv5m-9pm6-hqp3) in `@hono/node-server` and [GHSA-h7mg-cq63-vhpq](https://github.com/advisories/GHSA-h7mg-cq63-vhpq), [GHSA-4m76-xfj5-7975](https://github.com/advisories/GHSA-4m76-xfj5-7975), [GHSA-4h7h-rv7c-7m2v](https://github.com/advisories/GHSA-4h7h-rv7c-7m2v), [GHSA-46wx-v44x-9hh2](https://github.com/advisories/GHSA-46wx-v44x-9hh2) and [GHSA-3gg2-335m-rxc6](https://github.com/advisories/GHSA-3gg2-335m-rxc6) in `hono`; `server-v0.1.0-rc.1` to `rc.3` carry affected versions (`rc.3` alone for GHSA-qv5m-9pm6-hqp3). None of them reaches the server through these packages: it takes requests through the MCP SDK's Node adapter, not through the code these advisories fix (#184).
- A request path that URL parsing would change, such as `/x/..\mcp` or `/%2e%2e/mcp`, is refused with 400. Before, it was routed to `/mcp` while a reverse proxy matching the raw path saw a different path, so a path rule at the proxy could be bypassed; `/mcp` still required a bearer token. This is the issue of GHSA-jpvv-r467-5p4w, in the SDK's adapter rather than in `@hono/node-server`; `server-v0.1.0-rc.1` to `rc.3` are affected (#184).
