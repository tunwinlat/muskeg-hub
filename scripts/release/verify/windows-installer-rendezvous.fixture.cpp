#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <objbase.h>
#include "installer-rendezvous.h"
#include "installer-peer.h"
#include <cstdlib>
#include <string>

static HANDLE cancelOnVerify = nullptr;
static DWORD delayOnVerify = 0;
static bool didVerify = false;
// Fixture-only link substitution: installer-peer.cpp is compiled separately
// with the two split verifier symbols renamed; production never links these.
namespace muskeg::windows {
bool VerifyElevatedInstallerClient(HANDLE pipe, HANDLE local, HANDLE peer) {
  const bool valid = GetProcessId(local) == GetCurrentProcessId() && VerifyInstallerPipeClient(pipe, peer);
  if (valid) didVerify = true;
  if (valid && cancelOnVerify) SetEvent(cancelOnVerify);
  if (valid && delayOnVerify) Sleep(delayOnVerify);
  return valid;
}
bool VerifyFilteredHostServer(HANDLE pipe, HANDLE local, HANDLE peer) {
  const bool valid = GetProcessId(local) == GetCurrentProcessId() && VerifyInstallerPipeServer(pipe, peer);
  if (valid) didVerify = true;
  if (valid && cancelOnVerify) SetEvent(cancelOnVerify);
  if (valid && delayOnVerify) Sleep(delayOnVerify);
  return valid;
}
}
namespace {
struct Handle { HANDLE value = nullptr; ~Handle() { if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value); } };
constexpr DWORD kAccess = PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE;
std::wstring nonce() {
  GUID guid{};
  if (FAILED(CoCreateGuid(&guid))) return {};
  const auto bytes = reinterpret_cast<const unsigned char*>(&guid);
  constexpr wchar_t hex[] = L"0123456789abcdef";
  std::wstring result;
  for (size_t i = 0; i < sizeof(guid); ++i) { result += hex[bytes[i] >> 4]; result += hex[bytes[i] & 15]; }
  return result;
}
int client(const wchar_t* name, HANDLE host, const std::wstring& mode) {
  Handle cancel{CreateEventW(nullptr, TRUE, FALSE, nullptr)};
  if (!cancel.value) return 12;
  if (mode == L"cancel-client") cancelOnVerify = cancel.value;
  if (mode == L"deadline-client") delayOnVerify = 2500;
  Handle pipe{muskeg::windows::OpenInstallerRendezvous(name, GetCurrentProcess(), host,
      mode == L"deadline-client" ? 2000 : 5000, cancel.value)};
  if (pipe.value == INVALID_HANDLE_VALUE) return (mode == L"cancel-client" || mode == L"deadline-client") && !didVerify ? 13 : 10;
  DWORD flags = 0;
  if (!GetHandleInformation(pipe.value, &flags) || (flags & HANDLE_FLAG_INHERIT)) return 11;
  Sleep(1000);
  return 0;
}
int server(const wchar_t* executable, const std::wstring& mode, DWORD unrelatedPid) {
  if (mode != L"mutual" && mode != L"wrong-host" && mode != L"wrong-client" && mode != L"cancel-server" && mode != L"cancel-client" &&
      mode != L"deadline-server" && mode != L"deadline-client") return 20;
  const std::wstring name = nonce();
  if (name.empty()) return 21;
  Handle host{OpenProcess(kAccess, FALSE, GetCurrentProcessId())};
  Handle other{OpenProcess(kAccess, FALSE, unrelatedPid)};
  Handle inherited{OpenProcess(kAccess, TRUE, mode == L"wrong-host" ? unrelatedPid : GetCurrentProcessId())};
  if (!host.value || !other.value || !inherited.value) return 22;
  muskeg::windows::InstallerRendezvous pending;
  if (!muskeg::windows::CreateInstallerRendezvous(name.c_str(), host.value, pending)) return 23;
  Handle cancel{CreateEventW(nullptr, TRUE, FALSE, nullptr)};
  if (!cancel.value) return 24;
  if (mode == L"cancel-server") cancelOnVerify = cancel.value;
  if (mode == L"deadline-server") delayOnVerify = 2500;
  SIZE_T bytes = 0;
  InitializeProcThreadAttributeList(nullptr, 1, 0, &bytes);
  auto attrs = static_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(HeapAlloc(GetProcessHeap(), 0, bytes));
  if (!attrs) return 25;
  if (!InitializeProcThreadAttributeList(attrs, 1, 0, &bytes)) { HeapFree(GetProcessHeap(), 0, attrs); return 26; }
  const BOOL updated = UpdateProcThreadAttribute(attrs, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
      &inherited.value, sizeof(inherited.value), nullptr, nullptr);
  std::wstring command = L"\"" + std::wstring(executable) + L"\" client " + name + L" " +
      std::to_wstring(reinterpret_cast<UINT_PTR>(inherited.value)) + L" " + mode;
  STARTUPINFOEXW startup{}; startup.StartupInfo.cb = sizeof(startup); startup.lpAttributeList = attrs;
  PROCESS_INFORMATION created{};
  const BOOL started = updated && CreateProcessW(executable, command.data(), nullptr, nullptr, TRUE,
      EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW, nullptr, nullptr, &startup.StartupInfo, &created);
  DeleteProcThreadAttributeList(attrs); HeapFree(GetProcessHeap(), 0, attrs);
  if (!started) return 27;
  Handle child{created.hProcess}, thread{created.hThread};
  Handle accepted{muskeg::windows::AcceptInstallerRendezvous(pending, host.value,
      mode == L"wrong-client" ? other.value : child.value, mode == L"deadline-server" ? 2000 : 5000, cancel.value)};
  Handle second{muskeg::windows::AcceptInstallerRendezvous(pending, host.value, child.value, 50, nullptr)};
  if (second.value != INVALID_HANDLE_VALUE) return 33;
  DWORD flags = 0;
  if (accepted.value != INVALID_HANDLE_VALUE && (!GetHandleInformation(accepted.value, &flags) || (flags & HANDLE_FLAG_INHERIT))) return 34;
  if (WaitForSingleObject(child.value, 5000) != WAIT_OBJECT_0) return 28;
  DWORD status = 0;
  if (!GetExitCodeProcess(child.value, &status)) return 29;
  if (mode == L"mutual") return accepted.value != INVALID_HANDLE_VALUE && status == 0 ? 0 : 30;
  if (mode == L"wrong-client") return accepted.value == INVALID_HANDLE_VALUE ? 0 : 31;
  if (mode == L"cancel-server" || mode == L"deadline-server") return didVerify && accepted.value == INVALID_HANDLE_VALUE ? 0 : 35;
  return status == 10 ? 0 : 32;
}
}
int wmain(int argc, wchar_t** argv) {
  if (argc == 5 && std::wstring(argv[1]) == L"client") {
    Handle host{reinterpret_cast<HANDLE>(static_cast<UINT_PTR>(_wcstoui64(argv[3], nullptr, 10)))};
    return client(argv[2], host.value, argv[4]);
  }
  if (argc == 2 && std::wstring(argv[1]) == L"bounds") {
    const auto name = nonce();
    muskeg::windows::InstallerRendezvous pending, duplicate, aborted, invalid;
    Handle cancel{CreateEventW(nullptr, TRUE, TRUE, nullptr)};
    if (!cancel.value || !muskeg::windows::CreateInstallerRendezvous(name.c_str(), GetCurrentProcess(), pending)) return 40;
    if (muskeg::windows::CreateInstallerRendezvous(name.c_str(), GetCurrentProcess(), duplicate)) return 45;
    const std::wstring fullName = L"\\\\.\\pipe\\muskeg-installer-" + name;
    Handle broad{CreateFileW(fullName.c_str(), GENERIC_WRITE, 0, nullptr, OPEN_EXISTING, SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION, nullptr)};
    if (broad.value != INVALID_HANDLE_VALUE || GetLastError() != ERROR_ACCESS_DENIED) return 49;
    if (muskeg::windows::CreateInstallerRendezvous(L"short", GetCurrentProcess(), invalid)) return 41;
    if (muskeg::windows::OpenInstallerRendezvous(name.c_str(), GetCurrentProcess(), GetCurrentProcess(), 50, cancel.value) != INVALID_HANDLE_VALUE) return 46;
    if (!muskeg::windows::CreateInstallerRendezvous(nonce().c_str(), GetCurrentProcess(), aborted)) return 47;
    Handle stopped{muskeg::windows::AcceptInstallerRendezvous(aborted, GetCurrentProcess(), GetCurrentProcess(), 50, cancel.value)};
    if (stopped.value != INVALID_HANDLE_VALUE) return 42;
    Handle timed{muskeg::windows::AcceptInstallerRendezvous(pending, GetCurrentProcess(), GetCurrentProcess(), 50, nullptr)};
    if (timed.value != INVALID_HANDLE_VALUE) return 43;
    muskeg::windows::InstallerRendezvous afterTimeout;
    if (!muskeg::windows::CreateInstallerRendezvous(name.c_str(), GetCurrentProcess(), afterTimeout)) return 50;
    Handle retry{muskeg::windows::AcceptInstallerRendezvous(pending, GetCurrentProcess(), GetCurrentProcess(), 50, nullptr)};
    if (retry.value != INVALID_HANDLE_VALUE) return 48;
    if (muskeg::windows::OpenInstallerRendezvous(L"short", GetCurrentProcess(), GetCurrentProcess(), 50, nullptr) != INVALID_HANDLE_VALUE) return 44;
    return 0;
  }
  if (argc != 3) return 1;
  return server(argv[0], argv[1], std::wcstoul(argv[2], nullptr, 10));
}
