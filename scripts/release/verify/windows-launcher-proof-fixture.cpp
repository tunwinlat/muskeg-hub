#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <tlhelp32.h>
#include <cstdio>
#include <string>
#include <vector>

extern "C" int wmainCRTStartup();

extern "C" __declspec(safebuffers) int WINAPI ProofEntry() {
  constexpr char marker[] = "FIXTURE-RAW-ENTRY\n";
  DWORD written = 0;
  if (!WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), marker, sizeof(marker) - 1, &written, nullptr) ||
      written != sizeof(marker) - 1) {
    ExitProcess(90);
  }
  return wmainCRTStartup();
}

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

bool denied(const std::wstring& path, DWORD access = GENERIC_READ) {
  HANDLE file = CreateFileW(path.c_str(), access, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
      nullptr, OPEN_EXISTING, 0, nullptr);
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

std::wstring environment(const wchar_t* name) {
  wchar_t actual[MAX_PATH]{};
  const DWORD length = GetEnvironmentVariableW(name, actual, MAX_PATH);
  return length && length < MAX_PATH ? actual : L"";
}

bool samePath(std::wstring actual, std::wstring expected) {
  while (!actual.empty() && actual.back() == L'\\') actual.pop_back();
  while (!expected.empty() && expected.back() == L'\\') expected.pop_back();
  return !actual.empty() && _wcsicmp(actual.c_str(), expected.c_str()) == 0;
}

DWORD accessProbe(const std::wstring& path, DWORD access, DWORD flags = 0) {
  HANDLE file = CreateFileW(path.c_str(), access, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
      nullptr, OPEN_EXISTING, flags, nullptr);
  if (file == INVALID_HANDLE_VALUE) return GetLastError();
  CloseHandle(file);
  return ERROR_SUCCESS;
}

bool verifyLoaderPolicy(const std::wstring& image) {
  PROCESS_MITIGATION_IMAGE_LOAD_POLICY policy{};
  if (!GetProcessMitigationPolicy(GetCurrentProcess(), ProcessImageLoadPolicy, &policy, sizeof(policy)) ||
      !policy.NoRemoteImages || !policy.NoLowMandatoryLabelImages || !policy.PreferSystem32Images) return false;
  wchar_t system[MAX_PATH]{};
  wchar_t current[MAX_PATH]{};
  const UINT systemLength = GetSystemDirectoryW(system, MAX_PATH);
  const DWORD currentLength = GetCurrentDirectoryW(MAX_PATH, current);
  if (!systemLength || systemLength >= MAX_PATH || !currentLength || currentLength >= MAX_PATH ||
      !samePath(current, system)) return false;
  const DWORD blockedAccess[] = {FILE_ADD_FILE, FILE_ADD_SUBDIRECTORY, DELETE};
  for (const DWORD access : blockedAccess) {
    if (accessProbe(current, access, FILE_FLAG_BACKUP_SEMANTICS) != ERROR_ACCESS_DENIED) return false;
  }
  const auto runtime = image.substr(0, image.find_last_of(L'\\'));
  for (const DWORD access : blockedAccess) {
    if (accessProbe(runtime, access, FILE_FLAG_BACKUP_SEMANTICS) != ERROR_ACCESS_DENIED) return false;
  }

  const HMODULE systemModule = LoadLibraryExW(L"version.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
  if (!systemModule) return false;
  wchar_t modulePath[MAX_PATH]{};
  const DWORD moduleLength = GetModuleFileNameW(systemModule, modulePath, MAX_PATH);
  const std::wstring systemPrefix = std::wstring(system) + L"\\";
  const bool expectedVersion = moduleLength && moduleLength < MAX_PATH &&
      samePath(modulePath, systemPrefix + L"version.dll");
  if (!expectedVersion) {
    FreeLibrary(systemModule);
    return false;
  }
  const HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPMODULE, GetCurrentProcessId());
  if (snapshot == INVALID_HANDLE_VALUE) {
    FreeLibrary(systemModule);
    return false;
  }
  MODULEENTRY32W entry{};
  entry.dwSize = sizeof(entry);
  bool success = Module32FirstW(snapshot, &entry) != FALSE;
  unsigned modules = 0;
  if (success) {
    do {
      ++modules;
      if (_wcsnicmp(entry.szExePath, systemPrefix.c_str(), systemPrefix.size()) != 0 &&
          !samePath(entry.szExePath, image)) {
        success = false;
        break;
      }
    } while (Module32NextW(snapshot, &entry));
    success = success && GetLastError() == ERROR_NO_MORE_FILES && modules >= 2;
  }
  CloseHandle(snapshot);
  FreeLibrary(systemModule);
  return success;
}
}  // namespace

int wmain(int argc, wchar_t** argv) {
  std::fputs("fixture: wmain\n", stderr);
  BOOL member = FALSE;
  if (!appContainer() || !IsProcessInJob(GetCurrentProcess(), nullptr, &member) || !member) return fail(10);
  if (argc == 2 && std::wstring(argv[1]) == L"--leaf") {
    Sleep(45000);
    return 0;
  }
  if (argc != 1) return 11;
  std::fputs("fixture: token and job checked\n", stderr);
  wchar_t image[MAX_PATH]{};
  const DWORD imageLength = GetModuleFileNameW(nullptr, image, MAX_PATH);
  if (!imageLength || imageLength >= MAX_PATH) return fail(12);
  std::wstring sibling, otherProfile, expectedProfile, expectedContainer, mode, workspace;
  if (!readPath(sibling) || !readPath(otherProfile) || !readPath(expectedProfile) ||
      !readPath(expectedContainer) || !readPath(mode) || !readPath(workspace)) return fail(13);
  if (!roundTrip(workspace + L"\\fixture-entered.txt")) return fail(18);
  std::puts("FIXTURE-ENTERED");
  std::fflush(stdout);
  if (!verifyLoaderPolicy(image)) return fail(20);
  std::puts("LOADER-VERIFIED");
  std::fflush(stdout);
  std::fputs("fixture: inputs received\n", stderr);
  if (!roundTrip(workspace + L"\\workspace-proof.txt")) return fail(14);
  if (!roundTrip(expectedProfile + L"\\profile-proof.txt")) return fail(15);
  std::fputs("fixture: scoped workspace and profile exercised\n", stderr);
  const std::wstring expectedTemp = expectedContainer + L"\\Temp";
  const auto localAppData = environment(L"LOCALAPPDATA");
  const auto temp = environment(L"TEMP");
  const auto tmp = environment(L"TMP");
  using GetTempPathFunction = DWORD(WINAPI*)(DWORD, LPWSTR);
  const auto tempPath2 = reinterpret_cast<GetTempPathFunction>(
      GetProcAddress(GetModuleHandleW(L"kernel32.dll"), "GetTempPath2W"));
  wchar_t pathBuffer[MAX_PATH]{};
  const DWORD pathLength = tempPath2 ? tempPath2(MAX_PATH, pathBuffer) : GetTempPathW(MAX_PATH, pathBuffer);
  const std::wstring apiPath = pathLength && pathLength < MAX_PATH ? pathBuffer : L"";

  const bool localAppDataMatches = samePath(localAppData, expectedContainer);
  const bool userProfileMatches = samePath(environment(L"USERPROFILE"), expectedProfile);
  const bool tempMatches = samePath(temp, expectedTemp);
  const bool tmpMatches = samePath(tmp, expectedTemp);
  const bool apiMatches = samePath(apiPath, expectedTemp);
  std::fputs("fixture: effective paths compared\n", stderr);
  const bool localWrite = localAppDataMatches && roundTrip(localAppData + L"\\local-proof.txt");
  const bool tempWrite = tempMatches && roundTrip(temp + L"\\temp-proof.txt");
  const bool tmpWrite = tmpMatches && roundTrip(tmp + L"\\tmp-proof.txt");
  const bool apiWrite = apiMatches && roundTrip(apiPath + L"api-proof.txt");
  std::fprintf(stderr, "fixture: round trips %d%d%d%d\n", localWrite, tempWrite, tmpWrite, apiWrite);
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION job{};
  const BOOL readJob = QueryInformationJobObject(nullptr, JobObjectExtendedLimitInformation, &job, sizeof(job), nullptr);
  const DWORD jobResult = readJob ? ERROR_SUCCESS : GetLastError();
  const DWORD activeLimit = (job.BasicLimitInformation.LimitFlags & JOB_OBJECT_LIMIT_ACTIVE_PROCESS)
      ? job.BasicLimitInformation.ActiveProcessLimit : 0;
  if (!denied(sibling) || !denied(otherProfile)) return fail(16);
  const auto receipt = expectedProfile + L"\\..\\launch.receipt";
  const auto commit = expectedProfile + L"\\..\\launch.commit";
  for (const auto* path : {&receipt, &commit}) {
    if (!denied(*path) || !denied(*path, GENERIC_WRITE) || !denied(*path, DELETE)) return fail(17);
  }

  PROCESS_MITIGATION_CHILD_PROCESS_POLICY childPolicy{};
  const bool childRestricted = GetProcessMitigationPolicy(GetCurrentProcess(), ProcessChildProcessPolicy,
      &childPolicy, sizeof(childPolicy)) && childPolicy.NoChildProcessCreation;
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
  std::printf("READY %lu %lu %d%d%d%d%d %d%d%d%d %lu %lu %lu %lu %lu %d %d\n", GetCurrentProcessId(), process.dwProcessId,
      localAppDataMatches, userProfileMatches, tempMatches, tmpMatches, apiMatches,
      localWrite, tempWrite, tmpWrite, apiWrite, launchError, executeError, traverseError,
      jobResult, activeLimit, tempPath2 != nullptr, childRestricted);
  std::fflush(stdout);
  Sleep(45000);
  return 0;
}
