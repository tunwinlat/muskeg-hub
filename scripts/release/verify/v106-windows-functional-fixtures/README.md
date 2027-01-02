# Synthetic Windows Muse peer

This is an offline test program, not Meta software. Use only a disposable standard-user Windows desktop, a disposable same-attachment workspace and profile, and explicitly approve the generated file through the installed application's normal local Desktop picker. It does not fetch software, launch children, read requested files, contact a service, or contain credentials. Its account status and model are synthetic. It records no conversations or receipt files. It is not evidence of real-vendor behavior, network isolation, Windows 11 qualification, or privacy guarantees.

## Build and admission

On Windows x64 with the .NET 6 SDK and the win-x64 runtime pack available, from the repository root, select an empty, test-owned output directory on a fixed local drive:

```powershell
dotnet publish scripts/release/verify/v106-windows-functional-fixtures/muse.csproj -c Release -r win-x64 --self-contained true -p:PublishSingleFile=true -o C:\fixture-output
$env:FIXTURE_EXE = 'C:\fixture-output\muse.exe'
node --test scripts/release/verify/v106-windows-functional-fixtures/fixture.test.mjs
bun test scripts/release/verify/v106-windows-functional-fixtures/adapter.test.ts
```

The SDK may need its normal Microsoft runtime pack restored; the peer itself never performs network operations. A PE build and tests on the target Windows runner are still required. Select exactly this `muse.exe` in Desktop's Muse picker and approve the displayed path and SHA-256 through the actual confirmation dialog; never construct or copy approval receipts. The picker checks a fixed-drive canonical DOS path, stable file identity, PE architecture and executable type, and hashes the held file. It does not check vendor signature, version, or installation layout. The launcher additionally rejects reparse-point parents, rechecks the hash while holding the image, requires a medium-integrity interactive non-elevated user, and binds the process to a job. The picker approval alone is not a server grant or Private consent. Avoid directory junctions in the complete path. Codex selects its bundled binary and cannot use this picker route; no Codex fixture is supplied.

Use model `synthetic-muse-model`. Status returns a synthetic connected account. For a public Execute turn, send one exact prompt:

| Prompt | Observable result |
| --- | --- |
| `SYNTHETIC_MUSE_COMPLETE` | `SYNTHETIC_MUSE_COMPLETE_OK` |
| `SYNTHETIC_MUSE_PERMISSION` | Requests one read of `synthetic-permission.txt`; emits `SYNTHETIC_MUSE_PERMISSION_ALLOW` or `SYNTHETIC_MUSE_PERMISSION_DENY` after the real product decision. Create an ordinary single-link fixture file in the granted workspace for the allow path. The peer never reads it. |
| `SYNTHETIC_MUSE_HOLD` | Emits `SYNTHETIC_MUSE_HOLD_PID=<pid>` and holds the turn. Verify that exact process is gone using an independent process witness after cancellation. A protocol interrupt can produce a cancelled event, but direct-runtime cancellation may close the transport and retire the job without sending it. |

Unknown prompts, commands, malformed frames, and unsupported approval posture fail closed. The peer supports fresh sessions only. The packaged launcher starts it in the system directory; it echoes the `workspaceRoot` received through the protocol, and does not assume its own working directory is the workspace. It emits only fixed sentinels and a PID, never prompt contents or filesystem paths as markers.

Standard Private requires the ordinary product eligibility, PIN/consent, attachment and one-use claim gates. When launched with `serve --no-session-log` and an absolute `XDG_DATA_HOME`, the peer acknowledges `sessionDurability: ephemeral`, returns the requested `<XDG_DATA_HOME>/muse` and an empty session path, and writes no session data. These are properties of this synthetic peer only. Do not force a closed gate or substitute an approval or consent receipt to reach this path.

The fixture tests skip when neither `FIXTURE_EXE` nor `FIXTURE_DLL` is set. For portable protocol development, build the project for the local framework and set `FIXTURE_DLL` to its `muse.dll`; that does not test a Windows PE or the installed launcher. Test output and build directories are owned by the runner and should be retained or removed only under its authorized cleanup policy.
