# Agent guide

Read [CONTRIBUTING.md](CONTRIBUTING.md) for setup, testing, debugging and
contribution context.

## Build and test

Run commands from the repository root. See `CONTRIBUTING.md` for prerequisites
and resource setup; do not assume all tests are isolated or inexpensive, especially the integration tests.

- `npm run compile`: build the TypeScript project references.
- `npm run lint`: run ESLint.
- `npm run jest -- --runInBand path/to/file.test.ts`: run a focused Jest test.
  Jest finds `**/__tests__/**/*.test.ts`; some tests need a real Yocto project.
- `npm run test:grammar`: test the client TextMate grammar. See
  [grammar test instructions](client/test/grammars/README.md).
- `npm run test:integration`: run the compiled tests in VS Code via Xvfb.
  Compile after TypeScript changes and prepare Poky first. See
  [integration test instructions](integration-tests/README.md).
- `npm test`: run Jest, integration and grammar tests.

## Architecture

This is a TypeScript VS Code extension and a standalone BitBake language
server. The extension activates in `client/src/extension.ts`; the language
client in `client/src/language/languageClient.ts` connects to
`server/src/server.ts` using the VS Code language client/server libraries.
The server can also run in other editors; see [its README](server/README.md).

- `client/src/driver/BitbakeDriver.ts` manages settings and BitBake processes
  through the `ProcessFrontend` interface. `BitBakeSetupDriver` runs
  `bitbake-setup` host processes. `BitBakeProjectScanner` discovers project
  data and caches results per build configuration; `BitbakeEnvScanner` sends
  recipe and global environment scans to the server.
- `client/src/ui/` contains VS Code commands, tasks, terminals, views and
  workspace state. `client/src/language/` handles the language client,
  requests and embedded-language documents. `EmbeddedLanguageDocsManager`
  manages generated Bash and Python documents used by other language tools.
- `server/src/tree-sitter/` parses BitBake and Bash with `web-tree-sitter`
  and Wasm grammars. `Analyzer` tracks parsed documents and scan results.
  `server/src/connectionHandlers/` implements LSP features;
  `server/src/embedded-languages/` extracts embedded code.
  `BitBakeDocScanner` loads documentation, and
  `BitBakeProjectScannerClient` holds client-provided project scan data.
- `client/src/lib/` is the shared `vscode-bitbake-lib` package, including
  settings, scan results, requests and notifications. `server/src/lib` is a
  symlink to it. Keep both sides of the protocol consistent.
- Jest and `ts-jest` run in Node with VS Code mocks in `__mocks__/`.
  Client, shared-library and server tests live under their `__tests__/`
  directories. Integration tests in `integration-tests/` use Mocha and
  `@vscode/test-electron` with a VS Code extension host and Yocto fixture.
  TextMate grammar tests live in `client/test/grammars/`.

## Working practices

- Inspect existing code and tests before adding logic. Reuse existing helpers
  and abstractions rather than duplicating behavior or introducing speculative
  frameworks.
- Keep changes focused and reviewable. Split large files, commits and pull
  requests along meaningful boundaries, not arbitrary line counts. Avoid
  unrelated refactoring.
- Verify APIs and dependency names against the project or official
  documentation. Add dependencies only when needed and check their license
  and maintenance status. Never invent APIs or assume generated code works.
- Cover changed behavior and important edge cases with focused tests. Do not
  disable, delete or weaken failing tests to make a change pass. Run the
  smallest relevant checks first and report anything not run or failing.
- Preserve type safety and existing behavior unless a change is requested.
  Handle errors explicitly rather than hiding them with broad catches or
  success-shaped defaults.
- Keep documentation and comments concise, accurate and useful. Update
  directly affected documentation; explain why when the code cannot.
- Do not commit secrets, generated build outputs or dependencies. Preserve
  unrelated work and ask before destructive operations or rewriting history
  that others may depend on.

## Commit and pull request history

- Build an iterative, atomic history: each commit should represent one
  coherent, reviewable change and leave the project in a sensible state.
- Follow the repository's short imperative subject style, often
  `area: describe change`. Explain what changed and, especially, why in the
  body when the subject is not enough. Avoid narrating implementation steps.
- After iterations or review, prefer rebasing and incorporating fixups into
  the relevant commits when that makes the pull request easier to review.
  Keep separate follow-up commits when they make the history clearer. Do not
  rewrite shared history without coordinating with its owners.
- Follow the applicable AI disclosure policy for commits, pull requests and
  other contributions. The contributor remains responsible for understanding
  and validating AI-assisted work.
