#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <objbase.h>
#include "installer-rendezvous.h"
#include "installer-peer.h"
#include "installer-framing.h"
#include <cstdlib>
#include <string>
#include <thread>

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
int client(const wchar_t* name, HANDLE host, HANDLE hostReady, HANDLE clientReady, const std::wstring& mode) {
  Handle pipe{muskeg::windows::OpenOverlappedInstallerRendezvous(name, GetCurrentProcess(), host, 5000, nullptr)};
  if (pipe.value == INVALID_HANDLE_VALUE) return 10;
  if (!SetEvent(clientReady) || WaitForSingleObject(hostReady, 5000) != WAIT_OBJECT_0) return 11;
  if (mode == L"cancel") { Sleep(1000); return 0; }
  if (mode == L"peer-exit") { Sleep(100); return 0; }
  HANDLE owned = pipe.value; pipe.value = nullptr;
  const auto result = muskeg::windows::ExchangeInstallerFrames(owned, host, nullptr, 5000,
      muskeg::windows::InstallerFrameOrder::SendThenReceive, std::vector<uint8_t>{7});
  if (result.status != muskeg::windows::InstallerFrameStatus::Complete || result.received != std::vector<uint8_t>{8}) return 12;
  Sleep(1000);
  return 0;
}
int server(const wchar_t* executable, const std::wstring& mode, DWORD unrelatedPid) {
  if (mode != L"mutual" && mode != L"cancel" && mode != L"peer-exit") return 20;
  const std::wstring name = nonce();
  if (name.empty()) return 21;
  Handle host{OpenProcess(kAccess, FALSE, GetCurrentProcessId())};
  Handle other{OpenProcess(kAccess, FALSE, unrelatedPid)};
  Handle inherited{OpenProcess(kAccess, TRUE, mode == L"wrong-host" ? unrelatedPid : GetCurrentProcessId())};
  if (!host.value || !other.value || !inherited.value) return 22;
  muskeg::windows::InstallerRendezvous pending;
  if (!muskeg::windows::CreateOverlappedInstallerRendezvous(name.c_str(), host.value, pending)) return 23;
  Handle cancel{CreateEventW(nullptr, TRUE, FALSE, nullptr)};
  if (!cancel.value) return 24;
  if (mode == L"cancel-server") cancelOnVerify = cancel.value;
  if (mode == L"deadline-server") delayOnVerify = 2500;
  SECURITY_ATTRIBUTES eventAttributes{sizeof(eventAttributes), nullptr, TRUE};
  Handle hostReady{CreateEventW(&eventAttributes, TRUE, FALSE, nullptr)};
  Handle clientReady{CreateEventW(&eventAttributes, TRUE, FALSE, nullptr)};
  if (!hostReady.value || !clientReady.value) return 36;
  HANDLE inheritedHandles[] = {inherited.value, hostReady.value, clientReady.value};
  SIZE_T bytes = 0;
  InitializeProcThreadAttributeList(nullptr, 1, 0, &bytes);
  auto attrs = static_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(HeapAlloc(GetProcessHeap(), 0, bytes));
  if (!attrs) return 25;
  if (!InitializeProcThreadAttributeList(attrs, 1, 0, &bytes)) { HeapFree(GetProcessHeap(), 0, attrs); return 26; }
  const BOOL updated = UpdateProcThreadAttribute(attrs, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
      inheritedHandles, sizeof(inheritedHandles), nullptr, nullptr);
  std::wstring command = L"\"" + std::wstring(executable) + L"\" client " + name + L" " +
      std::to_wstring(reinterpret_cast<UINT_PTR>(inherited.value)) + L" " +
      std::to_wstring(reinterpret_cast<UINT_PTR>(hostReady.value)) + L" " +
      std::to_wstring(reinterpret_cast<UINT_PTR>(clientReady.value)) + L" " + mode;
  STARTUPINFOEXW startup{}; startup.StartupInfo.cb = sizeof(startup); startup.lpAttributeList = attrs;
  PROCESS_INFORMATION created{};
  const BOOL started = updated && CreateProcessW(executable, command.data(), nullptr, nullptr, TRUE,
      EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW, nullptr, nullptr, &startup.StartupInfo, &created);
  DeleteProcThreadAttributeList(attrs); HeapFree(GetProcessHeap(), 0, attrs);
  if (!started) return 27;
  Handle child{created.hProcess}, thread{created.hThread};
  Handle accepted{muskeg::windows::AcceptOverlappedInstallerRendezvous(pending, host.value,
      mode == L"wrong-client" ? other.value : child.value, mode == L"deadline-server" ? 2000 : 5000, cancel.value)};
  Handle second{muskeg::windows::AcceptOverlappedInstallerRendezvous(pending, host.value, child.value, 50, nullptr)};
  if (second.value != INVALID_HANDLE_VALUE) return 33;
  DWORD flags = 0;
  if (accepted.value != INVALID_HANDLE_VALUE && (!GetHandleInformation(accepted.value, &flags) || (flags & HANDLE_FLAG_INHERIT))) return 34;
  if (accepted.value == INVALID_HANDLE_VALUE || !SetEvent(hostReady.value) ||
      WaitForSingleObject(clientReady.value, 5000) != WAIT_OBJECT_0) return 37;
  HANDLE owned = accepted.value; accepted.value = nullptr;
  const ULONGLONG startedAt = GetTickCount64();
  if (mode == L"mutual") {
    const auto exchange = muskeg::windows::ExchangeInstallerFrames(owned, child.value, nullptr, 5000,
        muskeg::windows::InstallerFrameOrder::ReceiveThenSend, std::vector<uint8_t>{8});
    if (exchange.status != muskeg::windows::InstallerFrameStatus::Complete || exchange.received != std::vector<uint8_t>{7}) return 38;
  } else if (mode == L"cancel") {
    std::thread trigger([&] { Sleep(100); SetEvent(cancel.value); });
    const auto exchange = muskeg::windows::ExchangeInstallerFrames(owned, child.value, cancel.value, 5000,
        muskeg::windows::InstallerFrameOrder::SendThenReceive, std::vector<uint8_t>{7});
    trigger.join();
    if (exchange.status != muskeg::windows::InstallerFrameStatus::Cancelled || GetTickCount64() - startedAt >= 4000) return 39;
  } else {
    const auto exchange = muskeg::windows::ExchangeInstallerFrames(owned, child.value, nullptr, 5000,
        muskeg::windows::InstallerFrameOrder::SendThenReceive, std::vector<uint8_t>{7});
    if ((exchange.status != muskeg::windows::InstallerFrameStatus::PeerGone &&
         exchange.status != muskeg::windows::InstallerFrameStatus::Refused) || GetTickCount64() - startedAt >= 4000) return 40;
  }
  if (WaitForSingleObject(child.value, 5000) != WAIT_OBJECT_0) return 28;
  DWORD status = 0;
  if (!GetExitCodeProcess(child.value, &status)) return 29;
  return status == 0 ? 0 : 30;
}
}
int wmain(int argc, wchar_t** argv) {
  if (argc == 7 && std::wstring(argv[1]) == L"client") {
    Handle host{reinterpret_cast<HANDLE>(static_cast<UINT_PTR>(_wcstoui64(argv[3], nullptr, 10)))};
    Handle hostReady{reinterpret_cast<HANDLE>(static_cast<UINT_PTR>(_wcstoui64(argv[4], nullptr, 10)))};
    Handle clientReady{reinterpret_cast<HANDLE>(static_cast<UINT_PTR>(_wcstoui64(argv[5], nullptr, 10)))};
    return client(argv[2], host.value, hostReady.value, clientReady.value, argv[6]);
  }
  if (argc == 2) return server(argv[0], L"mutual", std::wcstoul(argv[1], nullptr, 10));
  if (argc != 3) return 1;
  return server(argv[0], argv[1], std::wcstoul(argv[2], nullptr, 10));
}
