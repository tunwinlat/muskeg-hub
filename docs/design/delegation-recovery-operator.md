# Protected delegation recovery operator fixture

The standalone server and Electron do not select a protected recovery store. This Linux-only operator tool provisions or inspects a dedicated profile for offline qualification. It does not enable wake dispatch, import an existing workspace, or start an application.

Use an existing empty, canonical, owner-only directory on a trusted local ext filesystem. The implementation needs compatible filesystem birth times and the system's `/usr/bin/flock`. It refuses group- or world-writable ancestors. Provider and agent processes must not be able to mutate the authority namespace.

```sh
bun packages/server-core/src/sessions/delegation-recovery-operator-cli.bun.ts provision /path/to/empty-profile
bun packages/server-core/src/sessions/delegation-recovery-operator-cli.bun.ts verify /path/to/empty-profile
```

Provisioning takes a nonblocking kernel lock on the open profile directory and writes a durable startup fence before opening SQLite. It never adopts a nonempty profile. A successful provision seals the identities of the profile, authority directory, database, and fence. Verification holds the same exclusive lease and requires the sealed format, safe permissions, expected schema, and valid snapshot. Process exit releases the lease. No PID file or stale-owner deletion is needed.

If provisioning is interrupted, keep the incomplete profile and its fence for inspection. Startup refuses prepared, incomplete, and retained prototype profiles. Verification never creates a missing store or repairs a changed identity. A new disposable profile must be provisioned explicitly.

Run the current tool's `check-legacy` command before considering an older executable for a given profile. It only admits a profile without a recovery directory or fence. Operator databases use version 2, which the prototype reader refuses. Older application executables may not recognize the startup fence. The operator must keep those executables away from prepared profiles and use a separate unconfigured profile for rollback. The admission check is not a server launcher.

This qualification covers Linux process interruption under a trusted writer. It does not qualify a hostile process running as that writer, restored copies of the entire trusted profile, physical power loss, or an installed or deployed provider runtime.
