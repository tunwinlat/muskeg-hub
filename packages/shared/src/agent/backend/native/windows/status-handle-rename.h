#pragma once
#include <windows.h>
#include <cstddef>
#include <cstring>

namespace muskeg::windows {
// Caller owns both handles and has already verified their identities. The
// caller must retain them through post-rename verification. No durability or
// old-target authentication is implied by this API result.
inline bool renameStatusFileByHandle(HANDLE source, HANDLE pinnedDirectory) {
  if (!source || source == INVALID_HANDLE_VALUE || !pinnedDirectory || pinnedDirectory == INVALID_HANDLE_VALUE) return false;
  constexpr wchar_t name[] = L"status.registry";
  alignas(FILE_RENAME_INFO) BYTE storage[offsetof(FILE_RENAME_INFO, FileName) + sizeof(name) - sizeof(wchar_t)]{};
  auto* info = reinterpret_cast<FILE_RENAME_INFO*>(storage);
  info->ReplaceIfExists = TRUE;
  info->RootDirectory = pinnedDirectory;
  info->FileNameLength = sizeof(name) - sizeof(wchar_t);
  std::memcpy(info->FileName, name, info->FileNameLength);
  return SetFileInformationByHandle(source, FileRenameInfo, info, static_cast<DWORD>(sizeof(storage))) != FALSE;
}
}  // namespace muskeg::windows
