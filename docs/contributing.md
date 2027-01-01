# Contributing to Atto integrations

Build, test, and packaging instructions for contributors.
For installation and wallet usage, see the [public guide](../README.md).

## Development

Requires Node.js 24.15.0 or newer; CI uses Node.js 24 on Linux, macOS, and Windows.

Run these commands from the repository root. The build compiles CLI first so
the wallet MCP and Nano adapter can resolve its exported library declarations.
The check command also builds the Nano adapter before checking Marketplace MCP:

```sh
npm ci
npm run build
npm run check
npm test
npm run test:integration
ATTO_TEST_KEYCHAIN=1 npm run test:keychain
npm run test:package
```

The Marketplace MCP is a separate workspace package. Its sources and tests live in
`atto-marketplace-mcp/`; its accepted tarball is included in `npm run pack` and
`npm run test:package`. The trusted npm release publishes the CLI, wallet MCP,
and Marketplace MCP together.

The CLI and its direct Commons dependencies now use the published 8.0.2
JavaScript verifier API. A regular `npm ci` installs the supported package set;
the optional `ATTO_COMMONS_LOCAL_VERSION` override is only for deliberate local
Commons development and does not change source package pins.

The root test runner exercises Atto CLI, wallet MCP, Marketplace private storage,
SQLite recovery, and stdio workflows on Linux, macOS, and Windows. Only fixtures
that execute Unix-specific shell/password-store programs are excluded on Windows.
Native Windows tests cover approval files, Nano storage, process restarts and
recovery using Node.js filesystem support. Source tests allow eight minutes on
every platform locally and on Linux and macOS CI. Windows CI keeps three
concurrent test files and allows twelve minutes for the source runner. Package
verification retains ten-minute CLI/wallet-MCP, three-minute Marketplace MCP,
and two-minute detached-global test-group limits. CI keeps a ten-minute source
step on Linux and macOS, a fifteen-minute source step on Windows, and a
twenty-minute package step within its thirty-five-minute test job. The Windows
source runner emits TAP so assertion and cleanup errors remain visible if a
later fixture reaches the overall deadline.

POSIX files retain owner and mode checks. Windows uses ordinary per-user profile
permissions without independently inspecting DACLs. Immutable publication, file
identity, link and symbolic-link checks remain active on both platforms. Normal
builds use Node.js and TypeScript; no permission executable, PowerShell checker,
compiler verification step or additional SDK is used. Printed Windows approval
commands still use PowerShell as the local terminal shell.

Private-wallet fixtures use `test/support/temporary-directory.mjs` and place
explicit wallet overrides beneath that canonical temporary root. Do not
hard-code `/tmp` or relax production symlink checks for macOS. Terminal
tests must mock the selected platform credential adapter rather than reach
a real user keychain. PTY EOF may be an empty read or `EIO`; both require
collecting the child exit status within the existing deadline before
classifying the command as a timeout.

Individual workspaces support `build`, `check`, and `test` scripts. Build before
running a workspace test directly. Build CLI first, then the Nano adapter before
building or checking Marketplace MCP.
The executables in a checkout are:

```sh
node atto-cli/dist/cli/main.js --help
node atto-mcp/dist/main.js --help
node atto-marketplace-mcp/dist/main.js --help
```

The Nano adapter is a library workspace and has no executable.

Tests use temporary profiles and mock nodes/workers. They cover CLI and MCP
parity, real SDK stdio sessions, shutdown, recovery restrictions, signing,
publication recovery, personal-label CRUD and pinned destination retries, global-directory
cache failures, and the public library boundary. Installed artifacts are
also exercised. Linux container integration tests and isolated native
password-store tests are separate checks; no test sends live funds or publishes
a package.

## Source ownership

| Responsibility | Owner |
| --- | --- |
| Wallet operation schemas, write approval, and MCP tool hints | `atto-cli/src/application/operations.ts` |
| Wallet dispatch and session lifecycle | `atto-cli/src/application/app.ts`; `wallet/lifecycle.ts` owns identity, settings, derivation, and reset; public library entry point `core.ts` |
| CLI commands and presentation | `atto-cli/src/cli/cli.ts`, `cli/commands/`, `cli/output.ts`, and `cli/onboarding.ts` |
| Receive candidates, recovery, and unresolved receive fences | `atto-cli/src/wallet/receive.ts`, shared by explicit and automatic receiving |
| Spending policy, reservations, and account availability | `atto-cli/src/spending/authority.ts` owns policy/access/pool/proposals; `ledger.ts` owns journal reservations; `payments.ts` and `relay-payments.ts` own selection, signing, publication, relay prep, and reconciliation |
| Terminal Marketplace approval presentation and proof validation | `atto-cli/src/marketplace/approval-preview.ts`, `proof-approval.ts`, `proof-frame.ts`, and `jvm-canonical.ts` |
| Wallet MCP protocol and transport | `atto-mcp/src/`, using the released CLI engine |
| Marketplace tools and resource-specific commands | `atto-marketplace-mcp/src/server.ts`, `tools/` (`common.ts`, `public-and-wallet.ts`, `payments.ts`, `shop.ts`, `account.ts`, `work.ts`), and `services.ts` |
| Direct payment negotiation and recovery | `atto-marketplace-mcp/src/direct-payments.ts` |
| Shared x402 offer, challenge, and proof validation | `atto-cli/src/marketplace/relay.ts`, used by Marketplace MCP and both wallets |
| Durable Marketplace mutations and private file uploads | `atto-marketplace-mcp/src/marketplace-mutation.ts` and `private-upload.ts` |
| Protected Marketplace mutations, setup, and terminal approval recovery | `atto-marketplace-mcp/src/protected-mutation.ts`, `setup.ts`, `setup-recovery.ts`, `browser-sign-in.ts`, and `approval-terminal.ts` |
| Marketplace profile persistence, private storage checks, and submission claims | `atto-marketplace-mcp/src/profile-store.ts`, `profile-error.ts`, and `private-directory.ts` |
| Marketplace canonical serialization, validation, and asset/network rules | `atto-marketplace-mcp/src/canonical-json.ts`, `marketplace-validation.ts`, and `asset-network.ts` |
| Nano native operation lifecycle and spend reservations | `atto-marketplace-nano-adapter/src/wallet.ts` and `journal.ts` |
| Bounded Nano JSON parsing | `atto-marketplace-nano-adapter/src/json.ts`, shared by RPC and local recovery inputs |

The CLI and wallet MCP are released contracts. Keep their exported interfaces,
operation schemas, command behavior, and persisted wallet records compatible.
The private Nano adapter is embedded in the public Marketplace MCP package. Preserve
financial recovery guarantees across all packages: retry the original request ID,
retain uncertain reservations and exact signed candidates, and hold the existing
account and wallet locks around the same state transitions. Moving a workflow
must include its recovery path and journal validation.

## Packaging

```sh
npm run pack
npm run pack -- --pack-destination /tmp/atto-artifacts
```

The CLI and wallet MCP use `0.0.0` as a development placeholder; Marketplace MCP
and the private Nano adapter currently use `0.1.0`. CI assigns all three public
packages the shared version calculated by semantic-release before testing and
publishing. It also aligns their exact CLI dependency pins. The private Nano
adapter keeps its independent version.

This produces CLI, wallet MCP, and Marketplace MCP tarballs. The Nano adapter
is a private source workspace bundled inside the Marketplace MCP tarball; it
does not need a separate npm release or installation. All three public tarballs
are published in dependency order: CLI, wallet MCP, then Marketplace MCP.
The root `package-lock.json` records the development dependency tree for
`npm ci`.

Repository guides follow the source checkout, so they can describe commands and
tools absent from an older npm release. The release workflow publishes the exact
tested CLI, wallet MCP, and Marketplace MCP tarballs and attaches all three to
the GitHub release. Retries verify the registry integrity of packages already
published before continuing with missing packages. Registry confirmation makes
up to 60 checks per package with five seconds between checks, without repeating
its publish command. HTTP request time counts toward the publish step's
25-minute deadline.

Each public package needs an npm trusted publisher for GitHub organization
`attocash`, repository `integrations`, workflow `release.yml`, and environment
`release`, with direct `npm publish` allowed. The publish job uses GitHub-hosted
runners and `id-token: write`.

The release workflow publishes two servers to the official
[MCP Registry](https://registry.modelcontextprotocol.io/).

| Server | npm package | Registry name |
| --- | --- | --- |
| [Atto Wallet](../atto-mcp/server.json) | `@attocash/mcp` | `io.github.attocash/wallet-mcp` |
| [Atto Marketplace](../atto-marketplace-mcp/server.json) | `@attocash/marketplace-mcp` | `io.github.attocash/marketplace-mcp` |

Keep each package's `mcpName` identical to the name in its `server.json`.
Release preparation sets the server and package versions in each manifest
to the tested npm version. After the protected release succeeds, separate
jobs publish the manifests using GitHub OIDC. If one fails, rerun that job.
The publisher accepts an identical active entry on retry. Older npm versions
without `mcpName` cannot be registered this way.

Packaging uses a temporary staging directory and leaves source package files
unchanged. Use the root script to produce release artifacts; plain `npm pack`
is blocked. `npm run test:package` builds and verifies the installed artifacts.

The CLI artifact bundles its direct Commons packages and their JavaScript
dependencies to preserve patched `ws` resolution. Native password-store
bindings remain normal npm dependencies so npm selects the correct platform
binaries. The wallet MCP stays a separate package with an exact dependency on
`@attocash/cli`; its SDK is not bundled. The Marketplace MCP package depends on the
matching CLI artifact and Commons 8.0.2. Its bundled Nano adapter shares that
CLI engine; the adapter's crypto dependencies remain normal npm dependencies.
Package verification installs Marketplace MCP without a separate adapter artifact
and verifies the embedded adapter in paired, global, and npm exec installations. For local Commons
packages, `ATTO_COMMONS_LOCAL_VERSION` makes staging verify the one installed
Commons closure and rewrites only the staged CLI dependency versions; source
manifests remain registry-pinned.

Verify installed tarballs when updating dependencies. Overrides and shrinkwrap
alone did not preserve the replacement outside Commons' exact dependency pins.
`npm ls ws` may flag the bundled patched version as outside those upstream pins,
while runtime resolution and the production audit use the patched copy. Remove
the override and bundle when Commons publishes compatible updated pins.
