#pragma once

#include <windows.h>

namespace muskeg::windows {

// The server creates a private first instance with PIPE_REJECT_REMOTE_CLIENTS.
// Each end receives a trusted, live handle to the expected process with
// PROCESS_QUERY_LIMITED_INFORMATION and SYNCHRONIZE. Verify before any
// application data crosses the pipe. These checks bind same-logon endpoints.
// The caller establishes image trust and any required elevation policy separately.
bool VerifyInstallerPipeClient(HANDLE serverPipe, HANDLE expectedClient);
bool VerifyInstallerPipeServer(HANDLE clientPipe, HANDLE expectedServer);

}  // namespace muskeg::windows

namespace muskeg::windows {
// Trusted bootstrap supplies both live process handles after protected image
// admission. The pipe must be non-inheritable, private, first-instance and
// local-only; the elevated client opens it with identification-only SQOS.
// Verify both endpoints before application data and require a separate one-use
// operation grant. Tokens do not prove consent. Routing remains hard-closed.
bool VerifyElevatedInstallerClient(HANDLE serverPipe, HANDLE expectedHost, HANDLE expectedInstaller);
bool VerifyFilteredHostServer(HANDLE clientPipe, HANDLE expectedInstaller, HANDLE expectedHost);
}
