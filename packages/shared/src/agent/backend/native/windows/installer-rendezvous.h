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
  bool overlapped_ = false;
  friend bool CreateInstallerRendezvous(const wchar_t*, HANDLE, InstallerRendezvous&);
  friend bool CreateOverlappedInstallerRendezvous(const wchar_t*, HANDLE, InstallerRendezvous&);
  friend HANDLE AcceptOverlappedInstallerRendezvous(InstallerRendezvous&, HANDLE, HANDLE, DWORD, HANDLE);
  friend HANDLE AcceptInstallerRendezvous(InstallerRendezvous&, HANDLE, HANDLE, DWORD, HANDLE);
};
// Create and accept consume the server object, even when either operation fails.
// Returned handles are non-inheritable. Failure returns INVALID_HANDLE_VALUE.
// The bootstrap must coordinate both checks before any application data.
// The synchronous variant returns blocking handles. No handshake or grant
// routing exists. Future integration must use bounded, cancellable I/O.
bool CreateInstallerRendezvous(const wchar_t* nonce, HANDLE expectedHost, InstallerRendezvous& pending);
HANDLE AcceptInstallerRendezvous(InstallerRendezvous& pending, HANDLE expectedHost, HANDLE expectedInstaller,
                                 DWORD timeoutMs, HANDLE abortEvent);
// Overlapped variant: pending connection cancellation owns its resources until
// kernel completion. At most 16 connection workers, including quarantined ones.
bool CreateOverlappedInstallerRendezvous(const wchar_t* nonce, HANDLE expectedHost, InstallerRendezvous& pending);
HANDLE AcceptOverlappedInstallerRendezvous(InstallerRendezvous& pending, HANDLE expectedHost, HANDLE expectedInstaller, DWORD timeoutMs, HANDLE abortEvent);
HANDLE OpenOverlappedInstallerRendezvous(const wchar_t* nonce, HANDLE expectedInstaller, HANDLE expectedHost, DWORD timeoutMs, HANDLE abortEvent);
HANDLE OpenInstallerRendezvous(const wchar_t* nonce, HANDLE expectedInstaller, HANDLE expectedHost,
                               DWORD timeoutMs, HANDLE abortEvent);
}
