#define WIN32_LEAN_AND_MEAN
#include "installer-rendezvous.h"
#include "installer-peer.h"
#include <string>

namespace muskeg::windows {
namespace {
// Read access includes the rights required by GetNamedPipeInfo. Never grant
// FILE_APPEND_DATA (also named FILE_CREATE_PIPE_INSTANCE for pipes).
constexpr DWORD kClientRights = FILE_READ_DATA | FILE_READ_ATTRIBUTES | FILE_READ_EA |
    READ_CONTROL | SYNCHRONIZE | FILE_WRITE_DATA;
struct Handle {
  HANDLE value = nullptr;
  ~Handle() { if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value); }
  HANDLE release() { HANDLE result = value; value = nullptr; return result; }
};

bool nameFor(const wchar_t* nonce, std::wstring& name) {
  if (!nonce) return false;
  size_t length = 0;
  while (length < 65 && nonce[length]) {
    const wchar_t c = nonce[length++];
    if (!((c >= L'0' && c <= L'9') || (c >= L'a' && c <= L'f'))) return false;
  }
  if (length < 32 || length > 64) return false;
  name = L"\\\\.\\pipe\\muskeg-installer-";
  name.append(nonce, length);
  return true;
}

bool liveLocal(HANDLE process) {
  return GetProcessId(process) == GetCurrentProcessId() &&
      WaitForSingleObject(process, 0) == WAIT_TIMEOUT;
}

bool noImpersonation() {
  Handle token;
  if (OpenThreadToken(GetCurrentThread(), TOKEN_QUERY, TRUE, &token.value)) return false;
  return GetLastError() == ERROR_NO_TOKEN;
}

// A bounded wait returns false for cancellation, peer exit or an invalid handle.
bool waitSlice(HANDLE peer, HANDLE abortEvent, DWORD milliseconds) {
  HANDLE handles[2] = {peer, abortEvent};
  const DWORD count = abortEvent ? 2 : 1;
  return WaitForMultipleObjects(count, handles, FALSE, milliseconds) == WAIT_TIMEOUT;
}

bool validTimeout(DWORD timeoutMs) { return timeoutMs > 0 && timeoutMs <= 30000; }

// Only the expected host account receives pipe access; no default DACL is used.
bool createAccountPipe(const std::wstring& name, HANDLE host, Handle& pipe) {
  Handle token;
  if (!OpenProcessToken(host, TOKEN_QUERY, &token.value)) return false;
  alignas(TOKEN_USER) BYTE user[sizeof(TOKEN_USER) + SECURITY_MAX_SID_SIZE]{};
  DWORD size = 0;
  if (!GetTokenInformation(token.value, TokenUser, user, sizeof(user), &size)) return false;
  PSID sid = reinterpret_cast<TOKEN_USER*>(user)->User.Sid;
  if (!IsValidSid(sid)) return false;
  alignas(ACL) BYTE aclStorage[sizeof(ACL) + sizeof(ACCESS_ALLOWED_ACE) + SECURITY_MAX_SID_SIZE]{};
  PACL acl = reinterpret_cast<PACL>(aclStorage);
  SECURITY_DESCRIPTOR descriptor{};
  if (!InitializeAcl(acl, sizeof(aclStorage), ACL_REVISION) ||
      !AddAccessAllowedAce(acl, ACL_REVISION, kClientRights, sid) ||
      !InitializeSecurityDescriptor(&descriptor, SECURITY_DESCRIPTOR_REVISION) ||
      !SetSecurityDescriptorDacl(&descriptor, TRUE, acl, FALSE) ||
      !SetSecurityDescriptorControl(&descriptor, SE_DACL_PROTECTED, SE_DACL_PROTECTED)) return false;
  SECURITY_ATTRIBUTES attributes{sizeof(attributes), &descriptor, FALSE};
  pipe.value = CreateNamedPipeW(name.c_str(), PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE,
      PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_NOWAIT | PIPE_REJECT_REMOTE_CLIENTS,
      1, 4096, 4096, 0, &attributes);
  return pipe.value != INVALID_HANDLE_VALUE;
}

bool verifyClient(HANDLE pipe, HANDLE local, HANDLE peer) { return VerifyElevatedInstallerClient(pipe, local, peer); }
bool verifyServer(HANDLE pipe, HANDLE local, HANDLE peer) { return VerifyFilteredHostServer(pipe, local, peer); }
}  // namespace

InstallerRendezvous::~InstallerRendezvous() {
  if (pipe_ != INVALID_HANDLE_VALUE) CloseHandle(pipe_);
}

bool CreateInstallerRendezvous(const wchar_t* nonce, HANDLE expectedHost, InstallerRendezvous& pending) {
  if (pending.used_) return false;
  pending.used_ = true;
  std::wstring name;
  Handle pipe;
  if (!nameFor(nonce, name) || !liveLocal(expectedHost) || !noImpersonation() ||
      !createAccountPipe(name, expectedHost, pipe) || !liveLocal(expectedHost)) return false;
  pending.pipe_ = pipe.release();
  return true;
}

HANDLE AcceptInstallerRendezvous(InstallerRendezvous& pending, HANDLE expectedHost, HANDLE expectedInstaller,
                                 DWORD timeoutMs, HANDLE abortEvent) {
  pending.used_ = true;
  Handle pipe{pending.pipe_};
  pending.pipe_ = INVALID_HANDLE_VALUE;
  if (pipe.value == INVALID_HANDLE_VALUE || !validTimeout(timeoutMs) || !liveLocal(expectedHost) ||
      !noImpersonation() || !waitSlice(expectedInstaller, abortEvent, 0)) return INVALID_HANDLE_VALUE;
  const ULONGLONG deadline = GetTickCount64() + timeoutMs;
  for (;;) {
    if (ConnectNamedPipe(pipe.value, nullptr) || GetLastError() == ERROR_PIPE_CONNECTED) {
      DWORD mode = PIPE_READMODE_BYTE | PIPE_WAIT;
      if (!SetNamedPipeHandleState(pipe.value, &mode, nullptr, nullptr) ||
          !waitSlice(expectedInstaller, abortEvent, 0) || !liveLocal(expectedHost) ||
          !verifyClient(pipe.value, expectedHost, expectedInstaller) ||
          GetTickCount64() >= deadline || !waitSlice(expectedInstaller, abortEvent, 0) ||
          !liveLocal(expectedHost)) return INVALID_HANDLE_VALUE;
      return pipe.release();
    }
    if (GetLastError() != ERROR_PIPE_LISTENING) return INVALID_HANDLE_VALUE;
    const ULONGLONG now = GetTickCount64();
    if (now >= deadline) return INVALID_HANDLE_VALUE;
    const DWORD slice = static_cast<DWORD>((deadline - now) < 25 ? (deadline - now) : 25);
    if (!waitSlice(expectedInstaller, abortEvent, slice)) return INVALID_HANDLE_VALUE;
  }
}

HANDLE OpenInstallerRendezvous(const wchar_t* nonce, HANDLE expectedInstaller, HANDLE expectedHost,
                               DWORD timeoutMs, HANDLE abortEvent) {
  std::wstring name;
  if (!nameFor(nonce, name) || !validTimeout(timeoutMs) || !liveLocal(expectedInstaller) ||
      !noImpersonation() || !waitSlice(expectedHost, abortEvent, 0)) return INVALID_HANDLE_VALUE;
  const ULONGLONG deadline = GetTickCount64() + timeoutMs;
  for (;;) {
    Handle pipe{CreateFileW(name.c_str(), kClientRights, 0, nullptr, OPEN_EXISTING,
                            SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION, nullptr)};
    if (pipe.value != INVALID_HANDLE_VALUE) {
      if (!waitSlice(expectedHost, abortEvent, 0) || !liveLocal(expectedInstaller) ||
          !verifyServer(pipe.value, expectedInstaller, expectedHost) || GetTickCount64() >= deadline ||
          !waitSlice(expectedHost, abortEvent, 0) || !liveLocal(expectedInstaller)) return INVALID_HANDLE_VALUE;
      return pipe.release();
    }
    const DWORD error = GetLastError();
    if (error != ERROR_FILE_NOT_FOUND && error != ERROR_PIPE_BUSY) return INVALID_HANDLE_VALUE;
    const ULONGLONG now = GetTickCount64();
    if (now >= deadline) return INVALID_HANDLE_VALUE;
    const DWORD slice = static_cast<DWORD>((deadline - now) < 25 ? (deadline - now) : 25);
    if (!waitSlice(expectedHost, abortEvent, slice)) return INVALID_HANDLE_VALUE;
  }
}
}  // namespace muskeg::windows
