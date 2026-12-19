# AGENTS.md

This file provides guidance to AI coding agents when working with code in this repository.

An MCP server (stdio) for Firebird 2.5+ databases, optionally through its own SSH tunnel. Configured only through
environment variables; the full list is in README.md.

## Commands

```bash
npm run build   # tsc -> dist/ (gitignored; also runs on npm install via "prepare")
npm run dev     # src/index.ts through tsx, which does not type-check
npm start       # run dist/index.js; needs FB_DATABASE and a reachable Firebird
```

- There are no tests and no linter. `npm run build` is the type check.
- MCP clients run `dist/index.js`, so source changes need a build and a server restart to take effect.
- The Firebird client is `@jeronimonunes/firebirdsql`, a fork (`jeronimonunes/node-firebirdsql` on GitHub). Comments and
  docs call it firebirdsql for short.

## Architecture

`src/index.ts` holds the tool definitions and handlers. On start it opens the SSH tunnel (if `SSH_HOST` is set) and
then the stdio transport; there is no test connection, so a bad database only shows up on the first query.

- **stdout belongs to the MCP protocol.** Log only to stderr (`process.stderr.write`).
- **One connection per operation.** `src/firebird-session.ts` opens a connection, runs the operation and always closes
  it. firebirdsql reconnects forever and never calls pending callbacks when its socket drops, so the session disables
  that reconnection and rejects the operation instead.
- **firebirdsql returns statement errors as the query result**, not as the callback error. Wrap query callbacks with
  `settleQuery` (`src/query-result.ts`), or failed writes look successful.
- **`src/bigint-json.ts` makes `JSON.stringify` write `bigint` as text** in the whole process, because firebirdsql gives
  `BIGINT` values as `bigint`.
- **Read-only mode** (`FB_READONLY=true`; off by default) has two layers in `src/readonly-query.ts`: the statement must
  start with SELECT or WITH and must not advance a generator (`GEN_ID(name, 0)` is allowed), and it runs in a read-only
  snapshot transaction that is always rolled back. `restore_database` is unavailable in this mode.
- **Tool availability depends on the configuration.** `backup_database`, `restore_database` and `get_database_stats`
  run local `gbak`/`gstat` executables, so they are hidden with an SSH tunnel. The tool list is filtered and the call
  handler rejects them too; keep both in sync. The server `instructions` and the `execute_query` description also
  change with read-only mode.

`src/ssh-tunnel.ts` listens on a random `127.0.0.1` port and forwards each connection over SSH. With a tunnel,
`FB_HOST`/`FB_PORT` are resolved from the SSH server's side (empty `FB_HOST` means the SSH server itself), and
`FB_DATABASE` is still the path on the Firebird server. After a drop, the next query reopens the SSH session. Without
`SSH_HOST_FINGERPRINT`, any host key is accepted.

## Conventions

- Everything is in English: README, code, comments, tool descriptions and error messages.
- New environment variables go in the README tables.
- Passwords in README examples are placeholders (`<your-password>`); `masterkey` is only the Firebird default.
