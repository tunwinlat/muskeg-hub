#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <cstdio>
#include <string>
#include <vector>

namespace {
bool appContainer() {
  HANDLE token = nullptr;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return false;
  DWORD value = 0, bytes = 0;
  const bool ok = GetTokenInformation(token, TokenIsAppContainer, &value, sizeof(value), &bytes) && value == 1;
  CloseHandle(token);
  return ok;
}

bool roundTrip(const std::wstring& path) {
  HANDLE file = CreateFileW(path.c_str(), GENERIC_READ | GENERIC_WRITE, 0, nullptr, CREATE_NEW, 0, nullptr);
  if (file == INVALID_HANDLE_VALUE) return false;
  constexpr char marker[] = "fixture";
  char actual[sizeof(marker)]{};
  DWORD bytes = 0;
  LARGE_INTEGER start{};
  const bool ok = WriteFile(file, marker, sizeof(marker), &bytes, nullptr) && bytes == sizeof(marker) &&
      SetFilePointerEx(file, start, nullptr, FILE_BEGIN) &&
      ReadFile(file, actual, sizeof(actual), &bytes, nullptr) && bytes == sizeof(actual) &&
      std::string(actual, sizeof(actual)) == std::string(marker, sizeof(marker));
  CloseHandle(file);
  return ok;
}

bool denied(const std::wstring& path) {
  HANDLE file = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING, 0, nullptr);
  if (file == INVALID_HANDLE_VALUE) return GetLastError() == ERROR_ACCESS_DENIED;
  CloseHandle(file);
  return false;
}

bool readPath(std::wstring& path) {
  HANDLE pipe = GetStdHandle(STD_INPUT_HANDLE);
  for (size_t i = 0; i < 32767; ++i) {
    wchar_t character = 0;
    DWORD read = 0;
    if (!ReadFile(pipe, &character, sizeof(character), &read, nullptr) || read != sizeof(character)) return false;
    if (!character) return !path.empty();
    path.push_back(character);
  }
  return false;
}

int fail(int stage) {
  std::fprintf(stderr, "Fixture stage %d, Windows error %lu\n", stage, GetLastError());
  return stage;
}

bool environmentMatches(const wchar_t* name, const std::wstring& expected) {
  wchar_t actual[MAX_PATH]{};
  const DWORD length = GetEnvironmentVariableW(name, actual, MAX_PATH);
  return length && length < MAX_PATH && _wcsicmp(actual, expected.c_str()) == 0;
}

DWORD accessProbe(const std::wstring& path, DWORD access, DWORD flags = 0) {
  HANDLE file = CreateFileW(path.c_str(), access, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
      nullptr, OPEN_EXISTING, flags, nullptr);
  if (file == INVALID_HANDLE_VALUE) return GetLastError();
  CloseHandle(file);
  return ERROR_SUCCESS;
}
}  // namespace

int wmain(int argc, wchar_t** argv) {
  BOOL member = FALSE;
  if (!appContainer() || !IsProcessInJob(GetCurrentProcess(), nullptr, &member) || !member) return fail(10);
  if (argc == 2 && std::wstring(argv[1]) == L"--leaf") {
    Sleep(45000);
    return 0;
  }
  if (argc != 1) return 11;
  if (!roundTrip(L"fixture-entered.txt")) return fail(18);
  std::puts("FIXTURE-ENTERED");
  std::fflush(stdout);
  wchar_t image[MAX_PATH]{};
  const DWORD imageLength = GetModuleFileNameW(nullptr, image, MAX_PATH);
  if (!imageLength || imageLength >= MAX_PATH) return fail(12);
  std::wstring sibling, otherProfile, expectedProfile, mode;
  if (!readPath(sibling) || !readPath(otherProfile) || !readPath(expectedProfile) || !readPath(mode)) return fail(13);
  if (!roundTrip(L"workspace-proof.txt")) return fail(14);
  if (!roundTrip(expectedProfile + L"\\profile-proof.txt")) return fail(15);
  const bool localAppDataMatches = environmentMatches(L"LOCALAPPDATA", expectedProfile);
  const bool userProfileMatches = environmentMatches(L"USERPROFILE", expectedProfile);
  const bool tempMatches = environmentMatches(L"TEMP", expectedProfile);
  const bool tmpMatches = environmentMatches(L"TMP", expectedProfile);
  std::fprintf(stderr, "Profile environment matches: LOCALAPPDATA=%d USERPROFILE=%d TEMP=%d TMP=%d\n",
      localAppDataMatches, userProfileMatches, tempMatches, tmpMatches);
  if (!denied(sibling) || !denied(otherProfile)) return fail(16);

  STARTUPINFOW startup{};
  startup.cb = sizeof(startup);
  PROCESS_INFORMATION process{};
  std::wstring command = L"\"" + std::wstring(image) + L"\" --leaf";
  DWORD launchError = ERROR_SUCCESS, executeError = ERROR_SUCCESS, traverseError = ERROR_SUCCESS;
  if (mode == L"descendant") {
    if (CreateProcessW(image, command.data(), nullptr, nullptr, FALSE, CREATE_NO_WINDOW,
        nullptr, nullptr, &startup, &process)) {
      CloseHandle(process.hThread);
      CloseHandle(process.hProcess);
    } else {
      launchError = GetLastError();
      const std::wstring imagePath(image);
      executeError = accessProbe(imagePath, FILE_EXECUTE);
      traverseError = accessProbe(imagePath.substr(0, imagePath.find_last_of(L'\\')), FILE_TRAVERSE,
          FILE_FLAG_BACKUP_SEMANTICS);
    }
  } else if (mode != L"leader") {
    return fail(19);
  }
  std::printf("READY %lu %lu %d%d%d%d %lu %lu %lu\n", GetCurrentProcessId(), process.dwProcessId,
      localAppDataMatches, userProfileMatches, tempMatches, tmpMatches, launchError, executeError, traverseError);
  std::fflush(stdout);
  Sleep(45000);
  return 0;
}
