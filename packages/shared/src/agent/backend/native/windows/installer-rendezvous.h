#pragma once
#include <windows.h>

namespace muskeg::windows {
// The trusted bootstrap supplies a cryptographically unpredictable 32-64 digit
// lowercase hexadecimal nonce, never renderer input, and retained live process
// handles with PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE. Image admission,
// handle delivery, consent and a one-use operation grant remain independent.
// No application data may be sent before both endpoints have verified each other.
// Returned handles are non-inheritable. The host creates before the helper opens.
// On false the caller must immediately close and retire the server handle.
// Open/create failures return INVALID_HANDLE_VALUE and close their handles.
// Peer verification does not prove that the other end has finished verifying;
// the bootstrap must coordinate both checks before any application data.
HANDLE CreateInstallerRendezvous(const wchar_t* nonce, HANDLE expectedHost);
bool AcceptInstallerRendezvous(HANDLE pipe, HANDLE expectedHost, HANDLE expectedInstaller,
                               DWORD timeoutMs, HANDLE abortEvent);
HANDLE OpenInstallerRendezvous(const wchar_t* nonce, HANDLE expectedInstaller, HANDLE expectedHost,
                               DWORD timeoutMs, HANDLE abortEvent);
}
