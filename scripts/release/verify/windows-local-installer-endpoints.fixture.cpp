#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <objbase.h>
#include "installer-peer.h"
#include <cstdlib>
#include <string>

namespace {
using muskeg::windows::VerifyInstallerPipeClient;
using muskeg::windows::VerifyInstallerPipeServer;

constexpr DWORD kWaitMs = 5000;
constexpr DWORD kPeerAccess = PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE;

struct Handle {
  HANDLE value = nullptr;
  ~Handle() { if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value); }
};

struct Attributes {
  LPPROC_THREAD_ATTRIBUTE_LIST value = nullptr;
  ~Attributes() {
    if (value) {
      DeleteProcThreadAttributeList(value);
      HeapFree(GetProcessHeap(), 0, value);
    }
  }
  bool init(HANDLE& inherited) {
    SIZE_T size = 0;
    InitializeProcThreadAttributeList(nullptr, 1, 0, &size);
    const auto list = static_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(HeapAlloc(GetProcessHeap(), 0, size));
    if (!list) return false;
    if (!InitializeProcThreadAttributeList(list, 1, 0, &size)) {
      HeapFree(GetProcessHeap(), 0, list);
      return false;
    }
    value = list;
    return UpdateProcThreadAttribute(value, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
        &inherited, sizeof(inherited), nullptr, nullptr) != FALSE;
  }
};

bool finishIo(HANDLE pipe, OVERLAPPED& io, bool done, DWORD& bytes) {
  if (done) return true;
  if (GetLastError() != ERROR_IO_PENDING) return false;
  if (WaitForSingleObject(io.hEvent, kWaitMs) != WAIT_OBJECT_0) {
    CancelIoEx(pipe, &io);
    GetOverlappedResult(pipe, &io, &bytes, TRUE);
    return false;
  }
  return GetOverlappedResult(pipe, &io, &bytes, FALSE) != FALSE;
}

bool connect(HANDLE pipe) {
  Handle event{CreateEventW(nullptr, TRUE, FALSE, nullptr)};
  if (!event.value) return false;
  OVERLAPPED io{};
  io.hEvent = event.value;
  DWORD bytes = 0;
  const bool done = ConnectNamedPipe(pipe, &io) != FALSE;
  if (!done && GetLastError() == ERROR_PIPE_CONNECTED) return true;
  return finishIo(pipe, io, done, bytes);
}

bool transfer(HANDLE pipe, char& byte, bool write) {
  Handle event{CreateEventW(nullptr, TRUE, FALSE, nullptr)};
  if (!event.value) return false;
  OVERLAPPED io{};
  io.hEvent = event.value;
  DWORD bytes = 0;
  const bool done = write ? WriteFile(pipe, &byte, 1, &bytes, &io) != FALSE
                          : ReadFile(pipe, &byte, 1, &bytes, &io) != FALSE;
  return finishIo(pipe, io, done, bytes) && bytes == 1;
}

int client(const wchar_t* name, HANDLE expectedServer) {
  Handle pipe{CreateFileW(name, GENERIC_READ | GENERIC_WRITE, 0, nullptr, OPEN_EXISTING,
      SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION | FILE_FLAG_OVERLAPPED, nullptr)};
  if (pipe.value == INVALID_HANDLE_VALUE) return 10;
  if (VerifyInstallerPipeClient(pipe.value, expectedServer)) return 11;
  if (!VerifyInstallerPipeServer(pipe.value, expectedServer)) return 12;
  char byte = '\0';
  if (!transfer(pipe.value, byte, false)) return 13;
  if (byte != 'S') return 14;
  byte = 'C';
  return transfer(pipe.value, byte, true) ? 0 : 15;
}

int server(const wchar_t* executable, const std::wstring& mode, DWORD unrelatedPid) {
  const bool wrongServer = mode == L"wrong-server";
  const bool wrongClient = mode == L"wrong-client";
  if (!wrongServer && !wrongClient && mode != L"mutual") return 20;
  GUID nonce{};
  wchar_t guid[40]{};
  if (FAILED(CoCreateGuid(&nonce)) || !StringFromGUID2(nonce, guid, 40)) return 21;
  const std::wstring name = LR"(\\.\pipe\muskeg-installer-endpoints-)" + std::wstring(guid);
  Handle pipe{CreateNamedPipeW(name.c_str(),
      PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE | FILE_FLAG_OVERLAPPED,
      PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_REJECT_REMOTE_CLIENTS, 1, 64, 64, 0, nullptr)};
  if (pipe.value == INVALID_HANDLE_VALUE) return 22;

  Handle other{OpenProcess(kPeerAccess, FALSE, unrelatedPid)};
  Handle expectedServer{OpenProcess(kPeerAccess, TRUE, wrongServer ? unrelatedPid : GetCurrentProcessId())};
  Attributes attributes;
  if (!other.value || !expectedServer.value || !attributes.init(expectedServer.value)) return 23;
  const auto processHandle = std::to_wstring(reinterpret_cast<UINT_PTR>(expectedServer.value));
  std::wstring command = L"\"" + std::wstring(executable) + L"\" client \"" + name + L"\" " + processHandle;
  STARTUPINFOEXW startup{};
  startup.StartupInfo.cb = sizeof(startup);
  startup.lpAttributeList = attributes.value;
  PROCESS_INFORMATION created{};
  if (!CreateProcessW(executable, command.data(), nullptr, nullptr, TRUE,
      EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW, nullptr, nullptr, &startup.StartupInfo, &created)) return 24;
  Handle child{created.hProcess};
  Handle thread{created.hThread};

  bool verified = false;
  bool wrongRoleRefused = false;
  bool replied = false;
  if (connect(pipe.value)) {
    const HANDLE expectedClient = wrongClient ? other.value : child.value;
    if (!wrongServer) {
      verified = VerifyInstallerPipeClient(pipe.value, expectedClient);
      wrongRoleRefused = !VerifyInstallerPipeServer(pipe.value, child.value);
      char byte = 'S';
      if (verified && !wrongClient) {
        replied = transfer(pipe.value, byte, true) && transfer(pipe.value, byte, false) && byte == 'C';
      }
      if (wrongClient) DisconnectNamedPipe(pipe.value);
    }
  }
  if (WaitForSingleObject(child.value, kWaitMs) != WAIT_OBJECT_0) {
    TerminateProcess(child.value, 1);
    WaitForSingleObject(child.value, kWaitMs);
    return 25;
  }
  DWORD status = 0;
  if (!GetExitCodeProcess(child.value, &status)) return 26;
  if (wrongServer) return status == 12 ? 0 : 27;
  if (wrongClient) return !verified && wrongRoleRefused && (status == 12 || status == 13) ? 0 : 28;
  return verified && wrongRoleRefused && replied && status == 0 ? 0 : 29;
}
}  // namespace

int wmain(int argc, wchar_t** argv) {
  if (argc == 4 && std::wstring(argv[1]) == L"client") {
    Handle expectedServer{reinterpret_cast<HANDLE>(static_cast<UINT_PTR>(_wcstoui64(argv[3], nullptr, 10)))};
    return client(argv[2], expectedServer.value);
  }
  if (argc != 3) return 1;
  return server(argv[0], argv[1], std::wcstoul(argv[2], nullptr, 10));
}
