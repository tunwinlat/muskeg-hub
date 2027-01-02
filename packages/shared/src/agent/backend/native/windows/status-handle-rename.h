#pragma once
#include <windows.h>
#include <cstddef>
#include <cstring>
#include <iterator>
#include <string>

namespace muskeg::windows {
// Caller owns both handles and has already verified their identities. The
// caller must retain them through post-rename verification. No durability or
// old-target authentication is implied by this API result.
inline bool renameStatusFileByHandle(HANDLE source, HANDLE pinnedDirectory) {
  if (!source || source == INVALID_HANDLE_VALUE || !pinnedDirectory || pinnedDirectory == INVALID_HANDLE_VALUE) {
    SetLastError(ERROR_INVALID_HANDLE); return false;
  }
  BY_HANDLE_FILE_INFORMATION directory{};
  if (!GetFileInformationByHandle(pinnedDirectory, &directory)) return false;
  if (!(directory.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) || (directory.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT)) {
    SetLastError(ERROR_INVALID_DATA); return false;
  }
  wchar_t finalPath[MAX_PATH + 5]{};
  const DWORD length = GetFinalPathNameByHandleW(pinnedDirectory, finalPath, static_cast<DWORD>(std::size(finalPath)),
                                                  FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
  if (!length) return false;
  if (length >= std::size(finalPath)) { SetLastError(ERROR_INSUFFICIENT_BUFFER); return false; }
  std::wstring name(finalPath, length);
  if (name.size() < 7 || name.compare(0, 4, LR"(\\?\)") != 0 || name[5] != L':' || name[6] != L'\\' ||
      !((name[4] >= L'A' && name[4] <= L'Z') || (name[4] >= L'a' && name[4] <= L'z'))) {
    SetLastError(ERROR_INVALID_DATA); return false;
  }
  if (name.back() != L'\\') name += L'\\';
  name += L"status.registry";
  constexpr size_t capacity = MAX_PATH + 32;
  if (name.size() >= capacity) { SetLastError(ERROR_INSUFFICIENT_BUFFER); return false; }
  alignas(FILE_RENAME_INFO) BYTE storage[offsetof(FILE_RENAME_INFO, FileName) + capacity * sizeof(wchar_t)]{};
  auto* info = reinterpret_cast<FILE_RENAME_INFO*>(storage);
  info->ReplaceIfExists = TRUE;
  info->RootDirectory = nullptr;
  info->FileNameLength = static_cast<DWORD>(name.size() * sizeof(wchar_t));
  std::memcpy(info->FileName, name.c_str(), info->FileNameLength);
  const auto used = offsetof(FILE_RENAME_INFO, FileName) + info->FileNameLength + sizeof(wchar_t);
  return SetFileInformationByHandle(source, FileRenameInfo, info, static_cast<DWORD>(used)) != FALSE;
}
}  // namespace muskeg::windows
