#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <objbase.h>
#include "installer-rendezvous.h"
#include "installer-peer.h"
#include <cstdlib>
#include <string>

// Fixture-only link substitution: installer-peer.cpp is compiled separately
// with the two split verifier symbols renamed; production never links these.
namespace muskeg::windows {
bool VerifyElevatedInstallerClient(HANDLE pipe, HANDLE local, HANDLE peer) {
  return GetProcessId(local) == GetCurrentProcessId() && VerifyInstallerPipeClient(pipe, peer);
}
bool VerifyFilteredHostServer(HANDLE pipe, HANDLE local, HANDLE peer) {
  return GetProcessId(local) == GetCurrentProcessId() && VerifyInstallerPipeServer(pipe, peer);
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
int client(const wchar_t* name, HANDLE host) {
  Handle pipe{muskeg::windows::OpenInstallerRendezvous(name, GetCurrentProcess(), host, 5000, nullptr)};
  if (pipe.value == INVALID_HANDLE_VALUE) return 10;
  DWORD flags = 0;
  if (!GetHandleInformation(pipe.value, &flags) || (flags & HANDLE_FLAG_INHERIT)) return 11;
  Sleep(1000);  // Keep the verified fixture process alive while the server checks it.
  return 0;
}
int server(const wchar_t* executable, const std::wstring& mode, DWORD unrelatedPid) {
  if (mode != L"mutual" && mode != L"wrong-host" && mode != L"wrong-client") return 20;
  const std::wstring name = nonce();
  if (name.empty()) return 21;
  Handle host{OpenProcess(kAccess, FALSE, GetCurrentProcessId())};
  Handle other{OpenProcess(kAccess, FALSE, unrelatedPid)};
  Handle inherited{OpenProcess(kAccess, TRUE, mode == L"wrong-host" ? unrelatedPid : GetCurrentProcessId())};
  if (!host.value || !other.value || !inherited.value) return 22;
  Handle pipe{muskeg::windows::CreateInstallerRendezvous(name.c_str(), host.value)};
  if (pipe.value == INVALID_HANDLE_VALUE) return 23;
  DWORD flags = 0;
  if (!GetHandleInformation(pipe.value, &flags) || (flags & HANDLE_FLAG_INHERIT)) return 24;
  SIZE_T bytes = 0;
  InitializeProcThreadAttributeList(nullptr, 1, 0, &bytes);
  auto attrs = static_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(HeapAlloc(GetProcessHeap(), 0, bytes));
  if (!attrs) return 25;
  if (!InitializeProcThreadAttributeList(attrs, 1, 0, &bytes)) { HeapFree(GetProcessHeap(), 0, attrs); return 26; }
  const BOOL updated = UpdateProcThreadAttribute(attrs, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
      &inherited.value, sizeof(inherited.value), nullptr, nullptr);
  std::wstring command = L"\"" + std::wstring(executable) + L"\" client " + name + L" " +
      std::to_wstring(reinterpret_cast<UINT_PTR>(inherited.value));
  STARTUPINFOEXW startup{}; startup.StartupInfo.cb = sizeof(startup); startup.lpAttributeList = attrs;
  PROCESS_INFORMATION created{};
  const BOOL started = updated && CreateProcessW(executable, command.data(), nullptr, nullptr, TRUE,
      EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW, nullptr, nullptr, &startup.StartupInfo, &created);
  DeleteProcThreadAttributeList(attrs); HeapFree(GetProcessHeap(), 0, attrs);
  if (!started) return 27;
  Handle child{created.hProcess}, thread{created.hThread};
  const bool accepted = muskeg::windows::AcceptInstallerRendezvous(pipe.value, host.value,
      mode == L"wrong-client" ? other.value : child.value, 5000, nullptr);
  if (WaitForSingleObject(child.value, 5000) != WAIT_OBJECT_0) return 28;
  DWORD status = 0;
  if (!GetExitCodeProcess(child.value, &status)) return 29;
  if (mode == L"mutual") return accepted && status == 0 ? 0 : 30;
  if (mode == L"wrong-client") return !accepted ? 0 : 31;
  return status == 10 ? 0 : 32;
}
}
int wmain(int argc, wchar_t** argv) {
  if (argc == 4 && std::wstring(argv[1]) == L"client") {
    Handle host{reinterpret_cast<HANDLE>(static_cast<UINT_PTR>(_wcstoui64(argv[3], nullptr, 10)))};
    return client(argv[2], host.value);
  }
  if (argc == 2 && std::wstring(argv[1]) == L"bounds") {
    const auto name = nonce();
    Handle pipe{muskeg::windows::CreateInstallerRendezvous(name.c_str(), GetCurrentProcess())};
    Handle cancel{CreateEventW(nullptr, TRUE, TRUE, nullptr)};
    if (pipe.value == INVALID_HANDLE_VALUE || !cancel.value) return 40;
    Handle duplicate{muskeg::windows::CreateInstallerRendezvous(name.c_str(), GetCurrentProcess())};
    if (duplicate.value != INVALID_HANDLE_VALUE) return 45;
    if (muskeg::windows::OpenInstallerRendezvous(name.c_str(), GetCurrentProcess(), GetCurrentProcess(), 50, cancel.value) != INVALID_HANDLE_VALUE) return 46;
    if (muskeg::windows::CreateInstallerRendezvous(L"short", GetCurrentProcess()) != INVALID_HANDLE_VALUE) return 41;
    if (muskeg::windows::AcceptInstallerRendezvous(pipe.value, GetCurrentProcess(), GetCurrentProcess(), 50, cancel.value)) return 42;
    if (muskeg::windows::AcceptInstallerRendezvous(pipe.value, GetCurrentProcess(), GetCurrentProcess(), 50, nullptr)) return 43;
    if (muskeg::windows::OpenInstallerRendezvous(L"short", GetCurrentProcess(), GetCurrentProcess(), 50, nullptr) != INVALID_HANDLE_VALUE) return 44;
    return 0;
  }
  if (argc != 3) return 1;
  return server(argv[0], argv[1], std::wcstoul(argv[2], nullptr, 10));
}
