#pragma once
#include <windows.h>

namespace muskeg::windows {
// Bootstrap supplies an unpredictable 32-64 digit lowercase hex nonce and
// retained, admitted process handles (QUERY_LIMITED_INFORMATION | SYNCHRONIZE).
// The account-wide ACL does not identify a process; endpoint checks are required.
// Image admission, consent, handle delivery and one-use grants are independent.
// This object owns a single server instance and cannot be copied or reused.
// Bootstrap must serialize all access to the object.
class InstallerRendezvous {
 public:
  InstallerRendezvous() = default;
  ~InstallerRendezvous();
  InstallerRendezvous(const InstallerRendezvous&) = delete;
  InstallerRendezvous& operator=(const InstallerRendezvous&) = delete;
 private:
  HANDLE pipe_ = INVALID_HANDLE_VALUE;
  bool used_ = false;
  friend bool CreateInstallerRendezvous(const wchar_t*, HANDLE, InstallerRendezvous&);
  friend HANDLE AcceptInstallerRendezvous(InstallerRendezvous&, HANDLE, HANDLE, DWORD, HANDLE);
};
// Create and accept consume the server object, even when either operation fails.
// Returned handles are non-inheritable. Failure returns INVALID_HANDLE_VALUE.
// The bootstrap must coordinate both checks before any application data.
// The returned handles use blocking I/O; no handshake or grant routing exists.
// Future integration must implement bounded, cancellable I/O before using them.
bool CreateInstallerRendezvous(const wchar_t* nonce, HANDLE expectedHost, InstallerRendezvous& pending);
HANDLE AcceptInstallerRendezvous(InstallerRendezvous& pending, HANDLE expectedHost, HANDLE expectedInstaller,
                                 DWORD timeoutMs, HANDLE abortEvent);
HANDLE OpenInstallerRendezvous(const wchar_t* nonce, HANDLE expectedInstaller, HANDLE expectedHost,
                               DWORD timeoutMs, HANDLE abortEvent);
}
