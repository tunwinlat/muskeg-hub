#include "../status-handle-rename.h"
#include <string>

namespace {
struct Handle {
  HANDLE value = INVALID_HANDLE_VALUE;
  ~Handle() { if (value != INVALID_HANDLE_VALUE) CloseHandle(value); }
  void close() { if (value != INVALID_HANDLE_VALUE) { CloseHandle(value); value = INVALID_HANDLE_VALUE; } }
};
bool writeThree(HANDLE file, const char* value) {
  DWORD count = 0;
  return WriteFile(file, value, 3, &count, nullptr) && count == 3 && FlushFileBuffers(file);
}
bool runCase(const std::wstring& base, bool blockTarget) {
  if (!CreateDirectoryW(base.c_str(), nullptr)) return false;
  Handle dir{CreateFileW(base.c_str(), FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES | READ_CONTROL, FILE_SHARE_READ, nullptr,
                         OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr)};
  if (dir.value == INVALID_HANDLE_VALUE) return false;
  const auto dest = base + L"\\status.registry", source = base + L"\\status.pending";
  Handle old{CreateFileW(dest.c_str(), GENERIC_READ | GENERIC_WRITE, 0, nullptr, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, nullptr)};
  if (old.value == INVALID_HANDLE_VALUE || !writeThree(old.value, "old")) return false;
  if (!blockTarget) old.close();
  Handle pending{CreateFileW(source.c_str(), GENERIC_READ | GENERIC_WRITE | READ_CONTROL | DELETE, FILE_SHARE_READ,
                             nullptr, CREATE_NEW, FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_WRITE_THROUGH, nullptr)};
  if (pending.value == INVALID_HANDLE_VALUE || !writeThree(pending.value, "new")) return false;
  FILE_ID_INFO before{};
  if (!GetFileInformationByHandleEx(pending.value, FileIdInfo, &before, sizeof(before))) return false;
  const bool renamed = muskeg::windows::renameStatusFileByHandle(pending.value, dir.value);
  if (blockTarget) return !renamed;
  if (!renamed) return false;
  Handle target{CreateFileW(dest.c_str(), GENERIC_READ | READ_CONTROL,
      FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, nullptr)};
  if (target.value == INVALID_HANDLE_VALUE) return false;
  FILE_ID_INFO after{}; char data[3]{}; DWORD count = 0;
  return GetFileInformationByHandleEx(target.value, FileIdInfo, &after, sizeof(after)) &&
      before.VolumeSerialNumber == after.VolumeSerialNumber &&
      std::memcmp(&before.FileId, &after.FileId, sizeof(before.FileId)) == 0 &&
      ReadFile(target.value, data, sizeof(data), &count, nullptr) && count == sizeof(data) &&
      std::memcmp(data, "new", sizeof(data)) == 0;
}
}
int wmain(int argc, wchar_t** argv) {
  if (argc != 2 || std::wstring(argv[1]) != L"--disposable-profile") return 2;
  wchar_t path[MAX_PATH]{};
  const DWORD length = GetTempPathW(MAX_PATH, path);
  if (!length || length >= MAX_PATH) return 3;
  const auto prefix = std::wstring(path) + L"muskeg-rename-fixture-" + std::to_wstring(GetCurrentProcessId()) +
      L"-" + std::to_wstring(GetTickCount64());
  if (!runCase(prefix + L"-open", false)) return 4;
  if (!runCase(prefix + L"-blocked", true)) return 5;
  return 0;
}
