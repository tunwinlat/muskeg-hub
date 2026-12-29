#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <objbase.h>
#include "installer-peer.h"
#include <cstdio>
#include <cstdlib>
#include <cwchar>
#include <string>

namespace {
struct Handle {
  HANDLE value = nullptr;
  ~Handle() { if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value); }
};

bool readLine(HANDLE pipe, std::string& line) {
  line.clear();
  while (line.size() < 4096) {
    char ch = '\0';
    DWORD count = 0;
    if (!ReadFile(pipe, &ch, 1, &count, nullptr) || count != 1) return false;
    line.push_back(ch);
    if (ch == '\n') return true;
  }
  return false;
}

bool writeLine(HANDLE pipe, const std::string& line) {
  DWORD written = 0;
  const auto size = static_cast<DWORD>(line.size());
  return WriteFile(pipe, line.data(), size, &written, nullptr) && written == size;
}
}  // namespace

int wmain(int argc, wchar_t** argv) {
  if (argc != 6) return 10;
  GUID nonce{};
  wchar_t text[40]{};
  if (FAILED(CoCreateGuid(&nonce)) || !StringFromGUID2(nonce, text, 40)) return 11;
  const std::wstring pipeName = LR"(\\.\pipe\muskeg-installer-proof-)" + std::wstring(text);
  Handle pipe{CreateNamedPipeW(pipeName.c_str(), PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE,
      PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_REJECT_REMOTE_CLIENTS, 1, 4096, 4096, 0, nullptr)};
  if (pipe.value == INVALID_HANDLE_VALUE) return 12;
  const std::wstring node = argv[1];
  std::wstring command = L"\"" + node + L"\" \"" + argv[2] + L"\" \"" + pipeName + L"\" \"" + argv[3] + L"\"";
  STARTUPINFOW startup{};
  startup.cb = sizeof(startup);
  PROCESS_INFORMATION created{};
  if (!CreateProcessW(node.c_str(), command.data(), nullptr, nullptr, FALSE, CREATE_NO_WINDOW,
      nullptr, nullptr, &startup, &created)) return 13;
  Handle process{created.hProcess};
  Handle thread{created.hThread};
  if (!ConnectNamedPipe(pipe.value, nullptr) && GetLastError() != ERROR_PIPE_CONNECTED) {
    TerminateProcess(process.value, 1);
    WaitForSingleObject(process.value, 3000);
    return 14;
  }
  Handle wrong{
    std::wstring(argv[4]) == L"mismatch"
        ? OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, std::wcstoul(argv[5], nullptr, 10))
        : nullptr,
  };
  const HANDLE expected = std::wstring(argv[4]) == L"mismatch" ? wrong.value : process.value;
  const auto out = GetStdHandle(STD_OUTPUT_HANDLE);
  const bool verified = muskeg::windows::VerifyInstallerPipeClient(pipe.value, expected);
  if (verified) {
    if (writeLine(out, "ATTESTED\n")) {
      std::string line;
      std::string reply;
      while (readLine(GetStdHandle(STD_INPUT_HANDLE), line) &&
          muskeg::windows::VerifyInstallerPipeClient(pipe.value, expected) &&
          writeLine(pipe.value, line) && readLine(pipe.value, reply) && writeLine(out, reply)) {}
    }
  } else {
    writeLine(out, "REFUSED\n");
  }
  DisconnectNamedPipe(pipe.value);
  if (WaitForSingleObject(process.value, 3000) == WAIT_TIMEOUT) {
    TerminateProcess(process.value, 1);
    WaitForSingleObject(process.value, 3000);
  }
  return 0;
}
