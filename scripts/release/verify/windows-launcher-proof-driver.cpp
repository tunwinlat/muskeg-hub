// Hosted proof target only. This executable is never a packaged launcher.
#define WIN32_LEAN_AND_MEAN
#include "launcher-core.h"
#include "scope-admission.h"
#include <objbase.h>
#include <cstdio>
#include <cwctype>
#include <string>

using namespace muskeg::windows;

namespace {
std::wstring freshId() {
  GUID id{};
  wchar_t text[40]{};
  if (FAILED(CoCreateGuid(&id)) || !StringFromGUID2(id, text, 40)) return {};
  std::wstring result;
  for (auto ch : text) {
    if (std::iswxdigit(ch)) result.push_back(static_cast<wchar_t>(std::towlower(ch)));
  }
  return result;
}

std::wstring directory() {
  wchar_t image[MAX_PATH]{};
  const DWORD size = GetModuleFileNameW(nullptr, image, MAX_PATH);
  if (!size || size >= MAX_PATH) return {};
  std::wstring path(image, size);
  return path.substr(0, path.find_last_of(L'\\'));
}

bool marker(const std::wstring& path) {
  HANDLE file = CreateFileW(path.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_NEW, 0, nullptr);
  if (file == INVALID_HANDLE_VALUE) return false;
  CloseHandle(file);
  return true;
}

bool sendPath(HANDLE pipe, const std::wstring& path) {
  DWORD bytes = 0;
  const auto size = static_cast<DWORD>((path.size() + 1) * sizeof(wchar_t));
  return WriteFile(pipe, path.c_str(), size, &bytes, nullptr) && bytes == size;
}

bool pinsWritableCopy(const std::wstring& fixture) {
  wchar_t temp[MAX_PATH]{}, copy[MAX_PATH]{};
  const DWORD length = GetTempPathW(MAX_PATH, temp);
  if (!length || length >= MAX_PATH || !GetTempFileNameW(temp, L"pqa", 0, copy)) return false;
  const std::wstring moved = std::wstring(copy) + L".moved";
  bool protectedImage = false;
  if (CopyFileW(fixture.c_str(), copy, FALSE)) {
    auto admitted = AdmitImage(Vendor::Antigravity, copy);
    if (admitted) {
      HANDLE writable = CreateFileW(copy, GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
          nullptr, OPEN_EXISTING, 0, nullptr);
      const bool writeRefused = writable == INVALID_HANDLE_VALUE && GetLastError() == ERROR_SHARING_VIOLATION;
      if (writable != INVALID_HANDLE_VALUE) CloseHandle(writable);
      const bool renameRefused = !MoveFileExW(copy, moved.c_str(), 0) && GetLastError() == ERROR_SHARING_VIOLATION;
      protectedImage = writeRefused && renameRefused;
    }
  }
  if (protectedImage) protectedImage = MoveFileExW(copy, moved.c_str(), 0) != FALSE;
  DeleteFileW(copy);
  DeleteFileW(moved.c_str());
  return protectedImage;
}
}  // namespace

int wmain(int argc, wchar_t** argv) {
  const auto root = directory();
  if (root.empty() || argc > 2) return 10;
  const std::wstring mode = argc == 2 ? argv[1] : L"";
  const auto fixture = root + L"\\proof-fixture.exe";
  if (mode == L"--image-refusals") {
    if (AdmitImage(Vendor::Muse, fixture) ||
        AdmitImage(Vendor::Antigravity, root + L"\\proof-fixture-altered.exe")) return 11;
    if (!AdmitImage(Vendor::Antigravity, fixture)) return 12;
    std::puts("PASS correct fixture trust, wrong publisher refusal, equal-length digest refusal");
    if (!pinsWritableCopy(fixture)) return 14;
    std::puts("PASS writable copy refused mutation and replacement while admitted, then released");
    return 0;
  }
  if (!mode.empty() && mode != L"--expect-refusal") return 13;

  auto image = AdmitImage(Vendor::Antigravity, fixture);
  if (!image) return 20;
  auto selected = AdmitPreparedScope(freshId());
  auto other = AdmitPreparedScope(freshId());
  if (!selected || !other) return 21;
  const auto sibling = selected->workspace() + L"\\..\\protected.txt";
  const auto otherProfile = other->providerProfile() + L"\\protected.txt";
  if (!marker(sibling) || !marker(otherProfile)) return 22;
  HANDLE providerInput = nullptr, driverOutput = nullptr;
  if (!CreatePipe(&providerInput, &driverOutput, nullptr, 0)) return 23;
  LaunchStatus status = LaunchStatus::InvalidInput;
  auto process = LaunchPrepared(std::move(image), std::move(selected), providerInput,
      GetStdHandle(STD_OUTPUT_HANDLE), GetStdHandle(STD_ERROR_HANDLE), status);
  CloseHandle(providerInput);
  if (mode == L"--expect-refusal") {
    CloseHandle(driverOutput);
    const bool cleaned = other->deleteProfileAfterDrain();
    if (process || status != LaunchStatus::LpacProofUnavailableCleanupComplete || !cleaned) {
      std::fprintf(stderr, "Launcher refusal status %d\n", static_cast<int>(status));
      return 26;
    }
    std::puts("PASS suspended launcher refused resume pending effective LPAC proof and cleaned the profiles");
    return 0;
  }
  const bool delivered = process && sendPath(driverOutput, sibling) && sendPath(driverOutput, otherProfile);
  CloseHandle(driverOutput);
  if (!delivered) {
    other->deleteProfileAfterDrain();
    return 24;
  }
  char line[32]{};
  const bool eof = std::fgets(line, sizeof(line), stdin) == nullptr && std::feof(stdin);
  const bool cancel = std::string(line) == "CANCEL\n";
  const bool drained = process->cancelAndDrain(10000);
  const bool cleaned = other->deleteProfileAfterDrain();
  if (!(eof || cancel) || !drained || !cleaned) return 25;
  std::puts(eof ? "EOF-DRAINED" : "CANCELLED");
  return 0;
}
