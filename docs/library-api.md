# Wallet engine API

Other local adapters can import the supported engine interface:

```js
import { createApplication, operations } from '@attocash/cli/core';

const application = createApplication({ directory: '/absolute/path/to/profile' });
try {
  const balances = await application.call('balances_get');
  console.log(balances);
  console.log(operations.map(operation => operation.name));
} finally {
  await application.close();
}
```

Omit `directory` to use the CLI default wallet. The exported `ApplicationSession`
interface provides `call(name, input?)`, `start()`, and `close()`. Call `start()`
for a persistent session that should run automatic receiving, and always call
`close()` when the session ends. Watches belong to that application session.
The library's `send` operation selects from the approved pool when `index` is
omitted, matching MCP. The `atto send` command supplies index `0` by default and
uses that automatic selection only with `--pool`.

Adapters requiring the MCP permission policy pass `access: 'mcp'`; that session
rechecks the profile's approved access before wallet mutations. Automatic
receiving follows that access mode too. Generic `limits_propose` only creates a
proposal in either mode. Recipient allowlists, when approved, are enforced on
every ATTO send in that profile.

The entry point also exports `operations`, `errorResult`, and `runDoctor`, plus
the `Operation`, `ApplicationOptions`, `ApplicationSession`, `DoctorOptions`,
`DoctorReport`, `DoctorCheck`, and `DoctorStatus` types. The `operations` catalog
contains the schemas and descriptions for the 40 public operations. Installed npm
releases may expose an earlier set.

`runDoctor({ directory, access: 'mcp' })` runs diagnostics without opening a
persistent application session. It accepts an optional abort `signal` and
`globalDirectory` check, returns a structured report, and can take up to 60
seconds. It does not repair settings or grant access. See the
[diagnostics guide](cli-reference.md#diagnostics) for checks and report semantics.

The public session does not expose recovery methods. Wallet creation, import,
backup, and reset remain terminal commands. The MCP
package calls this API directly and keeps one application session for its stdio
connection. `@attocash/cli/profiles` provides shared directory resolution;
`@attocash/cli/terminal` provides interactive setup and proposal review for the
terminal executables.

`@attocash/cli/internal-marketplace` provides the Marketplace workspaces with
private payment preparation, authorization, and recovery. Other wallet adapters
use `@attocash/cli/core`.

