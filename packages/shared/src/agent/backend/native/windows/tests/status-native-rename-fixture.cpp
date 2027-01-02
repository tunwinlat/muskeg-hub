#include <windows.h>
#include <winternl.h>
#include <cstddef>
#include <cstring>
#include <cstdio>
#include <string>

namespace {
// Fixture-only dynamic call. Microsoft documents the native information class
// and WDK structure, but the user-mode SDK declaration is not assumed here.
using NtSetInfo = NTSTATUS (NTAPI*)(HANDLE, PIO_STATUS_BLOCK, PVOID, ULONG, ULONG);
using ToDosError = ULONG (WINAPI*)(NTSTATUS);
struct NativeRename { BOOLEAN replace; HANDLE root; ULONG length; WCHAR name[1]; };
static_assert(offsetof(NativeRename, name) == offsetof(FILE_RENAME_INFO, FileName));
bool nativeRename(HANDLE source) {
  HMODULE ntdll = GetModuleHandleW(L"ntdll.dll");
  FARPROC rawCall = ntdll ? GetProcAddress(ntdll, "NtSetInformationFile") : nullptr;
  FARPROC rawConvert = ntdll ? GetProcAddress(ntdll, "RtlNtStatusToDosError") : nullptr;
  NtSetInfo call = nullptr; ToDosError convert = nullptr;
  static_assert(sizeof(call) == sizeof(rawCall) && sizeof(convert) == sizeof(rawConvert));
  std::memcpy(&call, &rawCall, sizeof(call));
  std::memcpy(&convert, &rawConvert, sizeof(convert));
  if (!call || !convert) { SetLastError(ERROR_PROC_NOT_FOUND); return false; }
  constexpr wchar_t name[] = L"status.registry";
  // The WDK specifies at least sizeof(struct) plus name bytes.
  alignas(NativeRename) BYTE buffer[sizeof(NativeRename) + sizeof(name)]{};
  auto* info = reinterpret_cast<NativeRename*>(buffer);
  info->replace = TRUE;
  info->root = nullptr;
  info->length = sizeof(name) - sizeof(wchar_t);
  std::memcpy(info->name, name, info->length);
  IO_STATUS_BLOCK io{};
  constexpr ULONG fileRenameInformation = 10;
  const NTSTATUS status = call(source, &io, info, static_cast<ULONG>(sizeof(buffer)), fileRenameInformation);
  if (status == 0x103) {
    std::fprintf(stderr, "native rename: unexpected pending status on synchronous handle\n");
    ExitProcess(20); // Do not let a pending request outlive its stack buffer.
  }
  if (status < 0) {
    std::fprintf(stderr, "native rename: NTSTATUS 0x%08lx\n", static_cast<unsigned long>(status));
    SetLastError(convert(status));
    return false;
  }
  if (io.Status < 0) {
    std::fprintf(stderr, "native rename: IO status 0x%08lx\n", static_cast<unsigned long>(io.Status));
    SetLastError(convert(io.Status));
    return false;
  }
  return true;
}
struct Handle {
  HANDLE value = INVALID_HANDLE_VALUE;
  ~Handle() { if (value != INVALID_HANDLE_VALUE) CloseHandle(value); }
  bool close() {
    if (value == INVALID_HANDLE_VALUE) return true;
    if (!CloseHandle(value)) return false;
    value = INVALID_HANDLE_VALUE;
    return true;
  }
};
bool fail(const char* step, DWORD error) {
  std::fprintf(stderr, "rename fixture: %s: Win32 %lu\n", step, static_cast<unsigned long>(error));
  return false;
}
bool writeThree(HANDLE file, const char* value) {
  DWORD count = 0;
  if (!WriteFile(file, value, 3, &count, nullptr)) return fail("write", GetLastError());
  if (count != 3) return fail("short write", ERROR_WRITE_FAULT);
  return FlushFileBuffers(file) || fail("flush", GetLastError());
}
bool runCase(const std::wstring& base, bool blockTarget) {
  if (!CreateDirectoryW(base.c_str(), nullptr)) return fail("create directory", GetLastError());
  Handle dir{CreateFileW(base.c_str(), FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES | READ_CONTROL, FILE_SHARE_READ, nullptr,
                         OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr)};
  if (dir.value == INVALID_HANDLE_VALUE) return fail("open directory", GetLastError());
  const auto dest = base + L"\\status.registry", source = base + L"\\status.pending";
  Handle old{CreateFileW(dest.c_str(), GENERIC_READ | GENERIC_WRITE, 0, nullptr, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, nullptr)};
  if (old.value == INVALID_HANDLE_VALUE) return fail("create target", GetLastError());
  if (!writeThree(old.value, "old")) return false;
  if (!blockTarget && !old.close()) return fail("close target", GetLastError());
  Handle pending{CreateFileW(source.c_str(), GENERIC_READ | GENERIC_WRITE | READ_CONTROL | DELETE, FILE_SHARE_READ,
                             nullptr, CREATE_NEW, FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_WRITE_THROUGH, nullptr)};
  if (pending.value == INVALID_HANDLE_VALUE) return fail("create source", GetLastError());
  if (!writeThree(pending.value, "new")) return false;
  FILE_ID_INFO before{};
  if (!GetFileInformationByHandleEx(pending.value, FileIdInfo, &before, sizeof(before))) return fail("source identity", GetLastError());
  SetLastError(ERROR_SUCCESS);
  const bool renamed = nativeRename(pending.value);
  const DWORD renameError = renamed ? ERROR_SUCCESS : GetLastError();
  if (blockTarget) {
    if (renamed) return fail("blocked target replaced", ERROR_SUCCESS);
    if (renameError != ERROR_SHARING_VIOLATION && renameError != ERROR_ACCESS_DENIED)
      return fail("blocked target unexpected error", renameError);
    return true;
  }
  if (!renamed) return fail("rename", renameError);
  Handle target{CreateFileW(dest.c_str(), GENERIC_READ | READ_CONTROL,
      FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, nullptr)};
  if (target.value == INVALID_HANDLE_VALUE) return fail("open published target", GetLastError());
  FILE_ID_INFO after{}; char data[3]{}; DWORD count = 0;
  if (!GetFileInformationByHandleEx(target.value, FileIdInfo, &after, sizeof(after))) return fail("target identity", GetLastError());
  if (before.VolumeSerialNumber != after.VolumeSerialNumber || std::memcmp(&before.FileId, &after.FileId, sizeof(before.FileId)) != 0)
    return fail("target identity mismatch", ERROR_INVALID_DATA);
  if (!ReadFile(target.value, data, sizeof(data), &count, nullptr)) return fail("read target", GetLastError());
  if (count != sizeof(data) || std::memcmp(data, "new", sizeof(data)) != 0) return fail("target content mismatch", ERROR_INVALID_DATA);
  return true;
}
}
int wmain(int argc, wchar_t** argv) {
  if (argc != 2 || std::wstring(argv[1]) != L"--disposable-profile") return 2;
  wchar_t path[MAX_PATH]{};
  const DWORD length = GetTempPathW(MAX_PATH, path);
  if (!length || length >= MAX_PATH) { fail("temp path", GetLastError()); return 3; }
  const auto prefix = std::wstring(path) + L"muskeg-rename-fixture-" + std::to_wstring(GetCurrentProcessId()) +
      L"-" + std::to_wstring(GetTickCount64());
  if (!runCase(prefix + L"-open", false)) return 4;
  if (!runCase(prefix + L"-blocked", true)) return 5;
  return 0;
}
