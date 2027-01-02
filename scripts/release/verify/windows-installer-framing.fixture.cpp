#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <objbase.h>
#include "installer-framing.h"
#include <thread>
#include <vector>
#include <string>

namespace {
struct Handle { HANDLE value = nullptr; ~Handle() { if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value); } };
bool io(HANDLE pipe, void* bytes, DWORD count, bool write) {
  Handle event{CreateEventW(nullptr, TRUE, FALSE, nullptr)};
  if (!event.value) return false;
  OVERLAPPED operation{}; operation.hEvent = event.value;
  DWORD done = 0;
  const BOOL ok = write ? WriteFile(pipe, bytes, count, &done, &operation) : ReadFile(pipe, bytes, count, &done, &operation);
  if (!ok && (GetLastError() != ERROR_IO_PENDING || !GetOverlappedResult(pipe, &operation, &done, TRUE))) return false;
  return done == count;
}
std::wstring pipeName() {
  GUID id{}; wchar_t text[40]{};
  if (FAILED(CoCreateGuid(&id)) || !StringFromGUID2(id, text, 40)) return {};
  return std::wstring(L"\\\\.\\pipe\\muskeg-frame-fixture-") + text;
}
int run(const std::wstring& mode) {
  const std::wstring name = pipeName();
  if (name.empty()) return 1;
  Handle server{CreateNamedPipeW(name.c_str(), PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED | FILE_FLAG_FIRST_PIPE_INSTANCE,
      PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_REJECT_REMOTE_CLIENTS, 1, 4096, 4096, 0, nullptr)};
  if (server.value == INVALID_HANDLE_VALUE) return 2;
  Handle client{CreateFileW(name.c_str(), GENERIC_READ | GENERIC_WRITE, 0, nullptr, OPEN_EXISTING,
      FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION, nullptr)};
  if (client.value == INVALID_HANDLE_VALUE) return 3;
  Handle event{CreateEventW(nullptr, TRUE, FALSE, nullptr)};
  if (!event.value) return 4;
  OVERLAPPED connection{}; connection.hEvent = event.value;
  if (!ConnectNamedPipe(server.value, &connection) && GetLastError() != ERROR_PIPE_CONNECTED) return 5;
  Handle cancel{CreateEventW(nullptr, TRUE, FALSE, nullptr)};
  if (!cancel.value) return 6;
  if (mode == L"pre-cancel") {
    SetEvent(cancel.value);
    HANDLE owned = client.value; client.value = nullptr;
    const auto result = muskeg::windows::ExchangeInstallerFrames(owned, GetCurrentProcess(), cancel.value, 3000,
        muskeg::windows::InstallerFrameOrder::SendThenReceive, std::vector<uint8_t>{7});
    uint8_t byte = 0; DWORD available = 0;
    const BOOL peeked = PeekNamedPipe(server.value, &byte, 1, nullptr, &available, nullptr);
    const DWORD error = peeked ? ERROR_SUCCESS : GetLastError();
    return result.status == muskeg::windows::InstallerFrameStatus::Cancelled &&
        ((peeked && available == 0) || (!peeked && error == ERROR_BROKEN_PIPE)) ? 0 : 13;
  }
  std::thread remote([&] {
    uint8_t input[5]{};
    for (auto& byte : input) if (!io(server.value, &byte, 1, false)) return;
    if (mode == L"timeout") { Sleep(250); return; }
    if (mode == L"disconnect") { DisconnectNamedPipe(server.value); return; }
    if (mode == L"cancel") { SetEvent(cancel.value); return; }
    if (mode == L"oversize") {
      uint8_t header[] = {0, 1, 0, 1}; io(server.value, header, 4, true); return;
    }
    uint8_t reply[] = {0, 0, 0, 2, 9, 8};
    for (auto& byte : reply) if (!io(server.value, &byte, 1, true)) return;
  });
  HANDLE owned = client.value; client.value = nullptr;
  const auto result = muskeg::windows::ExchangeInstallerFrames(owned, GetCurrentProcess(), cancel.value, mode == L"timeout" ? 100 : 3000,
      muskeg::windows::InstallerFrameOrder::SendThenReceive, std::vector<uint8_t>{7});
  remote.join();
  if (mode == L"roundtrip") return result.status == muskeg::windows::InstallerFrameStatus::Complete &&
      result.received == std::vector<uint8_t>({9, 8}) ? 0 : 7;
  if (mode == L"timeout") return result.status == muskeg::windows::InstallerFrameStatus::Deadline ? 0 : 12;
  if (mode == L"cancel") return result.status == muskeg::windows::InstallerFrameStatus::Cancelled ? 0 : 8;
  return result.status == muskeg::windows::InstallerFrameStatus::Refused ? 0 : 9;
}
}
int wmain(int argc, wchar_t** argv) {
  if (argc != 2) return 10;
  const std::wstring mode = argv[1];
  if (mode != L"roundtrip" && mode != L"oversize" && mode != L"disconnect" && mode != L"cancel" && mode != L"timeout" && mode != L"pre-cancel") return 11;
  return run(mode);
}
