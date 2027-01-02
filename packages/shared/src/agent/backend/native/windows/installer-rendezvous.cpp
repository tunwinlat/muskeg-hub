#define WIN32_LEAN_AND_MEAN
#include "installer-rendezvous.h"
#include "installer-peer.h"
#include <string>
#include <memory>
#include <atomic>
#include <new>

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

bool nameFor(const wchar_t* nonce, std::wstring& name, RendezvousKind kind = RendezvousKind::Installer) {
  if (!nonce) return false;
  size_t length = 0;
  while (length < 65 && nonce[length]) {
    const wchar_t c = nonce[length++];
    if (!((c >= L'0' && c <= L'9') || (c >= L'a' && c <= L'f'))) return false;
  }
  if (length < 32 || length > 64) return false;
  switch (kind) {
    case RendezvousKind::Installer: name = L"\\\\.\\pipe\\muskeg-installer-"; break;
    case RendezvousKind::StatusControl: name = L"\\\\.\\pipe\\muskeg-status-"; break;
    case RendezvousKind::StatusData: name = L"\\\\.\\pipe\\muskeg-status-data-"; break;
    default: return false;
  }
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
bool createAccountPipe(const std::wstring& name, HANDLE host, Handle& pipe, bool overlapped = false) {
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
  pipe.value = CreateNamedPipeW(name.c_str(), PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE | (overlapped ? FILE_FLAG_OVERLAPPED : 0),
      PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | (overlapped ? PIPE_WAIT : PIPE_NOWAIT) | PIPE_REJECT_REMOTE_CLIENTS,
      1, 4096, 4096, 0, &attributes);
  return pipe.value != INVALID_HANDLE_VALUE;
}

bool verifyClient(HANDLE pipe, HANDLE local, HANDLE peer) { return VerifyElevatedInstallerClient(pipe, local, peer); }
bool verifyServer(HANDLE pipe, HANDLE local, HANDLE peer) { return VerifyFilteredHostServer(pipe, local, peer); }

std::atomic<unsigned> activeConnects{0};
struct ConnectState {
  bool admitted = false;
  Handle pipe, host, peer, cancel;
  ULONGLONG deadline = 0;
  bool verified = false;
  bool status = false;
  ConnectState() {
    admitted = activeConnects.fetch_add(1, std::memory_order_relaxed) < 16;
    if (!admitted) activeConnects.fetch_sub(1, std::memory_order_relaxed);
  }
  ~ConnectState() { if (admitted) activeConnects.fetch_sub(1, std::memory_order_relaxed); }
};
bool duplicateProcess(HANDLE from, Handle& to) {
  return from && DuplicateHandle(GetCurrentProcess(), from, GetCurrentProcess(), &to.value, 0, FALSE, DUPLICATE_SAME_ACCESS);
}
DWORD remaining(ULONGLONG deadline) {
  const ULONGLONG now = GetTickCount64();
  return now >= deadline ? 0 : static_cast<DWORD>(deadline - now);
}
DWORD WINAPI connectWorker(void* raw) {
  std::unique_ptr<std::shared_ptr<ConnectState>> owner(static_cast<std::shared_ptr<ConnectState>*>(raw));
  ConnectState& x = **owner;
  Handle event{CreateEventW(nullptr, TRUE, FALSE, nullptr)};
  if (!event.value || !remaining(x.deadline) || !waitSlice(x.peer.value, x.cancel.value, 0)) return 0;
  OVERLAPPED operation{}; operation.hEvent = event.value;
  BOOL connected = ConnectNamedPipe(x.pipe.value, &operation);
  if (!connected) {
    const DWORD error = GetLastError();
    if (error == ERROR_PIPE_CONNECTED) connected = TRUE;
    else if (error == ERROR_IO_PENDING) {
      HANDLE waits[] = {event.value, x.cancel.value, x.peer.value};
      const DWORD outcome = WaitForMultipleObjects(3, waits, FALSE, remaining(x.deadline));
      DWORD bytes = 0;
      if (outcome != WAIT_OBJECT_0) {
        CancelIoEx(x.pipe.value, &operation);
        // The worker retains pipe, event and OVERLAPPED until the kernel finishes,
        // including ERROR_NOT_FOUND when completion races the cancel request.
        GetOverlappedResult(x.pipe.value, &operation, &bytes, TRUE);
        return 0;
      }
      connected = GetOverlappedResult(x.pipe.value, &operation, &bytes, FALSE);
    }
  }
  if (connected && remaining(x.deadline) && liveLocal(x.host.value) && waitSlice(x.peer.value, x.cancel.value, 0) &&
      (x.status ? VerifyInstallerPipeClient(x.pipe.value, x.peer.value) :
          verifyClient(x.pipe.value, x.host.value, x.peer.value)) &&
      remaining(x.deadline) && liveLocal(x.host.value) && waitSlice(x.peer.value, x.cancel.value, 0)) x.verified = true;
  return 0;
}
}  // namespace

InstallerRendezvous::~InstallerRendezvous() {
  if (pipe_ != INVALID_HANDLE_VALUE) CloseHandle(pipe_);
}

StatusServerPipe::~StatusServerPipe() { close(); }

bool StatusServerPipe::close() {
  if (value_ == INVALID_HANDLE_VALUE) return true;
  if (!CloseHandle(value_)) return false;
  value_ = INVALID_HANDLE_VALUE;
  return true;
}

HANDLE StatusServerPipe::release() {
  const auto value = value_;
  value_ = INVALID_HANDLE_VALUE;
  return value;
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

bool InstallerRendezvous::createOverlapped(const wchar_t* nonce, HANDLE expectedHost, RendezvousKind kind) {
  if (used_) return false;
  used_ = true;
  overlapped_ = true;
  kind_ = kind;
  std::wstring name;
  Handle pipe;
  if (!nameFor(nonce, name, kind) || !liveLocal(expectedHost) || !noImpersonation() ||
      !createAccountPipe(name, expectedHost, pipe, true) || !liveLocal(expectedHost)) return false;
  if (kind != RendezvousKind::Installer) statusNonce_ = nonce;
  pipe_ = pipe.release();
  return true;
}

HANDLE InstallerRendezvous::acceptOverlapped(HANDLE host, HANDLE peer, DWORD timeoutMs, HANDLE abortEvent, RendezvousKind kind) {
  used_ = true;
  Handle pipe{pipe_}; pipe_ = INVALID_HANDLE_VALUE;
  if (!overlapped_ || kind_ != kind || pipe.value == INVALID_HANDLE_VALUE || !validTimeout(timeoutMs) ||
      !liveLocal(host) || !noImpersonation() || !waitSlice(peer, abortEvent, 0)) return INVALID_HANDLE_VALUE;
  const ULONGLONG deadline = GetTickCount64() + timeoutMs;
  try {
    auto state = std::make_shared<ConnectState>();
    if (!state->admitted || !duplicateProcess(host, state->host) || !duplicateProcess(peer, state->peer) ||
        !(state->cancel.value = CreateEventW(nullptr, TRUE, FALSE, nullptr))) return INVALID_HANDLE_VALUE;
    state->pipe.value = pipe.release(); state->deadline = deadline;
    state->status = kind != RendezvousKind::Installer;
    if (!remaining(deadline) || !waitSlice(state->peer.value, abortEvent, 0)) return INVALID_HANDLE_VALUE;
    auto argument = std::unique_ptr<std::shared_ptr<ConnectState>>(new (std::nothrow) std::shared_ptr<ConnectState>(state));
    if (!argument) return INVALID_HANDLE_VALUE;
    Handle thread{CreateThread(nullptr, 0, connectWorker, argument.get(), 0, nullptr)};
    if (!thread.value) return INVALID_HANDLE_VALUE;
    argument.release();
    HANDLE waits[] = {thread.value, state->peer.value, abortEvent};
    const DWORD outcome = WaitForMultipleObjects(abortEvent ? 3 : 2, waits, FALSE, remaining(deadline));
    if (outcome == WAIT_OBJECT_0 && state->verified && remaining(deadline) &&
        liveLocal(host) && waitSlice(peer, abortEvent, 0)) return state->pipe.release();
    SetEvent(state->cancel.value);
  } catch (...) { return INVALID_HANDLE_VALUE; }
  return INVALID_HANDLE_VALUE;
}

HANDLE AcceptInstallerRendezvous(InstallerRendezvous& pending, HANDLE expectedHost, HANDLE expectedInstaller,
                                 DWORD timeoutMs, HANDLE abortEvent) {
  pending.used_ = true;
  Handle pipe{pending.pipe_};
  pending.pipe_ = INVALID_HANDLE_VALUE;
  if (pending.overlapped_ || pipe.value == INVALID_HANDLE_VALUE || !validTimeout(timeoutMs) || !liveLocal(expectedHost) ||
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

static HANDLE openInstallerRendezvous(const wchar_t* nonce, HANDLE expectedInstaller, HANDLE expectedHost,
                               DWORD timeoutMs, HANDLE abortEvent, bool overlapped, RendezvousKind kind = RendezvousKind::Installer) {
  std::wstring name;
  if (!nameFor(nonce, name, kind) || !validTimeout(timeoutMs) || !liveLocal(expectedInstaller) ||
      !noImpersonation() || !waitSlice(expectedHost, abortEvent, 0)) return INVALID_HANDLE_VALUE;
  const ULONGLONG deadline = GetTickCount64() + timeoutMs;
  for (;;) {
    Handle pipe{CreateFileW(name.c_str(), kClientRights, 0, nullptr, OPEN_EXISTING,
                            SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION | (overlapped ? FILE_FLAG_OVERLAPPED : 0), nullptr)};
    if (pipe.value != INVALID_HANDLE_VALUE) {
      if (!waitSlice(expectedHost, abortEvent, 0) || !liveLocal(expectedInstaller) ||
          !(kind != RendezvousKind::Installer ? VerifyInstallerPipeServer(pipe.value, expectedHost) :
              verifyServer(pipe.value, expectedInstaller, expectedHost)) || GetTickCount64() >= deadline ||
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
HANDLE OpenInstallerRendezvous(const wchar_t* nonce, HANDLE installer, HANDLE host, DWORD timeoutMs, HANDLE abortEvent) {
  return openInstallerRendezvous(nonce, installer, host, timeoutMs, abortEvent, false);
}
HANDLE OpenOverlappedInstallerRendezvous(const wchar_t* nonce, HANDLE installer, HANDLE host, DWORD timeoutMs, HANDLE abortEvent) {
  return openInstallerRendezvous(nonce, installer, host, timeoutMs, abortEvent, true);
}
bool CreateOverlappedInstallerRendezvous(const wchar_t* nonce, HANDLE host, InstallerRendezvous& pending) {
  return pending.createOverlapped(nonce, host, RendezvousKind::Installer);
}
HANDLE AcceptOverlappedInstallerRendezvous(InstallerRendezvous& pending, HANDLE host, HANDLE installer,
                                          DWORD timeoutMs, HANDLE abortEvent) {
  return pending.acceptOverlapped(host, installer, timeoutMs, abortEvent, RendezvousKind::Installer);
}
bool CreateStatusRendezvous(const wchar_t* nonce, HANDLE broker, InstallerRendezvous& pending, RendezvousKind kind) {
  return kind != RendezvousKind::Installer && pending.createOverlapped(nonce, broker, kind);
}
std::unique_ptr<StatusServerPipe> AcceptStatusRendezvous(
    InstallerRendezvous& pending, HANDLE broker, HANDLE host, DWORD timeoutMs, HANDLE abortEvent, RendezvousKind kind) {
  if (kind == RendezvousKind::Installer) return {};
  Handle pipe{pending.acceptOverlapped(broker, host, timeoutMs, abortEvent, kind)};
  if (pipe.value == INVALID_HANDLE_VALUE) return {};
  auto result = std::unique_ptr<StatusServerPipe>(new (std::nothrow) StatusServerPipe(pipe.value, kind, std::move(pending.statusNonce_)));
  if (result) pipe.release();
  return result;
}
HANDLE OpenStatusRendezvous(const wchar_t* nonce, HANDLE host, HANDLE broker, DWORD timeoutMs, HANDLE abortEvent, RendezvousKind kind) {
  if (kind == RendezvousKind::Installer) return INVALID_HANDLE_VALUE;
  return openInstallerRendezvous(nonce, host, broker, timeoutMs, abortEvent, true, kind);
}
}  // namespace muskeg::windows
