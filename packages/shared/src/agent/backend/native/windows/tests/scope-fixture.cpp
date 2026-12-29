#include "../scope-admission.h"
#include "../scope-token-policy.h"

#include <objbase.h>
#include <cstdio>
#include <vector>

using muskeg::windows::AdmitPreparedScope;
using muskeg::windows::CheckPackageAccessPolicy;
using muskeg::windows::PackageAccessPolicy;

std::wstring NewId() {
  GUID guid{};
  if (FAILED(CoCreateGuid(&guid))) return {};
  wchar_t formatted[40]{};
  if (!StringFromGUID2(guid, formatted, 40)) return {};
  std::wstring result;
  for (wchar_t character : formatted) {
    if (character >= L'A' && character <= L'F') character += L'a' - L'A';
    if ((character >= L'0' && character <= L'9') ||
        (character >= L'a' && character <= L'f')) result += character;
  }
  return result;
}

bool WriteMarker(const std::wstring& path) {
  HANDLE file = CreateFileW(path.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_NEW, 0, nullptr);
  if (file == INVALID_HANDLE_VALUE) return false;
  DWORD written = 0;
  const bool ok = WriteFile(file, "fixture", 7, &written, nullptr) && written == 7;
  CloseHandle(file);
  return ok;
}

bool ReadMarker(const std::wstring& path, bool allowed) {
  HANDLE file = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ,
      nullptr, OPEN_EXISTING, 0, nullptr);
  if (file == INVALID_HANDLE_VALUE) return !allowed && GetLastError() == ERROR_ACCESS_DENIED;
  char marker[7]{};
  DWORD read = 0;
  const bool ok = ReadFile(file, marker, sizeof(marker), &read, nullptr) &&
      read == sizeof(marker) && std::string(marker, read) == "fixture";
  CloseHandle(file);
  return allowed && ok;
}

bool RootMetadataDenied(const std::wstring& path) {
  HANDLE file = CreateFileW(path.c_str(), FILE_WRITE_ATTRIBUTES | FILE_WRITE_EA,
      FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING,
      FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  if (file != INVALID_HANDLE_VALUE) {
    CloseHandle(file);
    return false;
  }
  if (GetLastError() != ERROR_ACCESS_DENIED) return false;
  file = CreateFileW(path.c_str(), FILE_WRITE_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE,
      nullptr, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
  if (file == INVALID_HANDLE_VALUE) return GetLastError() == ERROR_SHARING_VIOLATION;
  CloseHandle(file);
  return false;
}

bool VerifyFixtureToken(HANDLE process, PSID expected, PSID expectedUser) {
  HANDLE token = nullptr;
  if (!OpenProcessToken(process, TOKEN_QUERY, &token)) {
    std::fprintf(stderr, "fixture token open error %lu\n", GetLastError());
    return false;
  }
  DWORD bytes = 0;
  DWORD isContainer = 0;
  alignas(TOKEN_APPCONTAINER_INFORMATION) BYTE packageInfo[
      sizeof(TOKEN_APPCONTAINER_INFORMATION) + SECURITY_MAX_SID_SIZE]{};
  TOKEN_GROUPS capabilities{};
  alignas(TOKEN_USER) BYTE userInfo[sizeof(TOKEN_USER) + SECURITY_MAX_SID_SIZE]{};
  const auto actual = reinterpret_cast<TOKEN_APPCONTAINER_INFORMATION*>(packageInfo);
  const bool packageRead = GetTokenInformation(
      token, TokenAppContainerSid, packageInfo, sizeof(packageInfo), &bytes) != FALSE;
  if (!packageRead) std::fprintf(stderr, "fixture package SID query error %lu\n", GetLastError());
  const bool capabilitiesRead = GetTokenInformation(
      token, TokenCapabilities, &capabilities, sizeof(capabilities), &bytes) != FALSE;
  if (!capabilitiesRead) std::fprintf(stderr, "fixture capabilities query error %lu\n", GetLastError());
  const bool packageMatches = packageRead && actual->TokenAppContainer &&
      EqualSid(actual->TokenAppContainer, expected);
  const bool userMatches = GetTokenInformation(
      token, TokenUser, userInfo, sizeof(userInfo), &bytes) &&
      EqualSid(reinterpret_cast<const TOKEN_USER*>(userInfo)->User.Sid, expectedUser);
  const bool container = GetTokenInformation(
      token, TokenIsAppContainer, &isContainer, sizeof(isContainer), &bytes) && isContainer;
  CloseHandle(token);
  return container && packageMatches && userMatches && capabilitiesRead && capabilities.GroupCount == 0;
}

int Launch(const std::wstring& image, PSID sid, PSID expectedUser, const std::wstring& workspace,
           std::wstring command, bool lpac) {
  SIZE_T bytes = 0;
  const DWORD attributeCount = lpac ? 2 : 1;
  InitializeProcThreadAttributeList(nullptr, attributeCount, 0, &bytes);
  std::vector<unsigned char> storage(bytes);
  auto attributes = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(storage.data());
  if (!InitializeProcThreadAttributeList(attributes, attributeCount, 0, &bytes)) return 30;
  SECURITY_CAPABILITIES caps{};
  caps.AppContainerSid = sid;
  DWORD packagesPolicy = PROCESS_CREATION_ALL_APPLICATION_PACKAGES_OPT_OUT;
  STARTUPINFOEXW startup{};
  startup.StartupInfo.cb = sizeof(startup);
  startup.lpAttributeList = attributes;
  PROCESS_INFORMATION process{};
  wchar_t system[MAX_PATH]{};
  const auto scopePath = workspace.substr(0, workspace.rfind(L'\\'));
  const auto localAppData = scopePath.substr(0, scopePath.rfind(L'\\'));
  auto environment = L"LOCALAPPDATA=" + localAppData;
  environment.push_back(L'\0');
  environment.push_back(L'\0');
  const bool started = GetSystemDirectoryW(system, MAX_PATH) &&
      UpdateProcThreadAttribute(attributes, 0, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
          &caps, sizeof(caps), nullptr, nullptr) &&
      (!lpac || UpdateProcThreadAttribute(attributes, 0,
          PROC_THREAD_ATTRIBUTE_ALL_APPLICATION_PACKAGES_POLICY,
          &packagesPolicy, sizeof(packagesPolicy), nullptr, nullptr)) &&
      CreateProcessW(image.c_str(), command.data(), nullptr, nullptr, FALSE,
          EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW | CREATE_SUSPENDED,
          environment.data(), system, &startup.StartupInfo, &process);
  if (!started) std::fprintf(stderr, "fixture process creation error %lu\n", GetLastError());
  DeleteProcThreadAttributeList(attributes);
  if (!started) return 31;
  DWORD result = 32;
  alignas(TOKEN_USER) BYTE userInfo[sizeof(TOKEN_USER) + SECURITY_MAX_SID_SIZE]{};
  DWORD userBytes = 0;
  const bool gotUser = GetTokenInformation(GetCurrentProcessToken(),
      TokenUser, userInfo, sizeof(userInfo), &userBytes) != FALSE;
  const auto user = reinterpret_cast<const TOKEN_USER*>(userInfo)->User.Sid;
  const auto measured = gotUser && EqualSid(expectedUser, user) ?
      CheckPackageAccessPolicy(process.hProcess, sid, expectedUser) :
      PackageAccessPolicy::Unavailable;
  const auto expected = lpac ? PackageAccessPolicy::Match : PackageAccessPolicy::Mismatch;
  const bool ran = measured == expected && VerifyFixtureToken(process.hProcess, sid, expectedUser) &&
      CheckPackageAccessPolicy(process.hProcess, user, user) == PackageAccessPolicy::Mismatch &&
      ResumeThread(process.hThread) == 1;
  if (ran) {
    std::puts(lpac ? "PASS: suspended opt-out token effective AAP denial" :
        "PASS: suspended ordinary token effective AAP allowance");
  } else {
    std::fprintf(stderr, "fixture access policy: opt-out %d, observed %d, expected %d\n",
        lpac, static_cast<int>(measured), static_cast<int>(expected));
  }
  CloseHandle(process.hThread);
  if (ran && WaitForSingleObject(process.hProcess, 15000) == WAIT_OBJECT_0) {
    if (!GetExitCodeProcess(process.hProcess, &result)) result = 33;
  } else {
    if (!ran) result = 35;
    TerminateProcess(process.hProcess, result);
    if (WaitForSingleObject(process.hProcess, 10000) != WAIT_OBJECT_0) result = 34;
  }
  CloseHandle(process.hProcess);
  return static_cast<int>(result);
}

int wmain(int argc, wchar_t** argv) {
  if (argc == 3 && std::wstring(argv[1]) == L"--positive-control") {
    return ReadMarker(argv[2], true) ? 0 : 25;
  }
  if (argc == 6 && std::wstring(argv[1]) == L"--fixture") {
    const std::wstring workspace(argv[2]), profile(argv[3]), otherProfile(argv[4]);
    if (!WriteMarker(workspace + L"\\written.txt")) return 11;
    if (!ReadMarker(workspace + L"\\written.txt", true)) return 12;
    if (!WriteMarker(profile + L"\\written.txt")) return 13;
    if (!ReadMarker(profile + L"\\written.txt", true)) return 14;
    if (!ReadMarker(otherProfile + L"\\cross.txt", false)) return 15;
    if (!ReadMarker(otherProfile + L"\\..\\protected.txt", false)) return 16;
    if (!RootMetadataDenied(workspace) || !RootMetadataDenied(profile)) return 23;
    if (!ReadMarker(argv[5], false)) return 24;
    return 0;
  }
  if (argc == 2 && std::wstring(argv[1]) == L"--elevated-refusal") {
    return AdmitPreparedScope(L"scope-fixture", NewId()) ? 17 : 0;
  }
  if (argc != 2 || !ReadMarker(argv[1], true) || AdmitPreparedScope(L"scope-fixture", L"..\\invalid")) return 18;
  if (CheckPackageAccessPolicy(nullptr, nullptr, nullptr) != PackageAccessPolicy::Unavailable) return 26;
  const auto firstId = NewId();
  auto first = AdmitPreparedScope(L"scope-fixture", firstId);
  if (!first) return 19;
  auto second = AdmitPreparedScope(L"scope-fixture", NewId());
  int result = 20;
  if (second && !EqualSid(first->packageSid(), second->packageSid()) &&
      !AdmitPreparedScope(L"scope-fixture", firstId) &&
      WriteMarker(second->providerProfile() + L"\\cross.txt") &&
      WriteMarker(second->providerProfile() + L"\\..\\protected.txt")) {
    wchar_t executable[MAX_PATH]{};
    const DWORD length = GetModuleFileNameW(nullptr, executable, MAX_PATH);
    if (length && length < MAX_PATH) {
      const std::wstring image(executable);
      result = Launch(image, first->packageSid(), first->userSid(), first->workspace(),
          L"\"" + image + L"\" --fixture \"" +
          first->workspace() + L"\" \"" + first->providerProfile() + L"\" \"" +
          second->providerProfile() + L"\" \"" + argv[1] + L"\"", true);
      if (result == 0) {
        result = Launch(image, first->packageSid(), first->userSid(), first->workspace(),
            L"\"" + image + L"\" --positive-control \"" + argv[1] + L"\"", false);
      }
    }
  }
  if (result != 34) {
    const bool firstClean = first->deleteProfileAfterDrain();
    const bool secondClean = !second || second->deleteProfileAfterDrain();
    if ((!firstClean || !secondClean) && result == 0) return 21;
  }
  if (result == 0 && AdmitPreparedScope(L"scope-fixture", firstId)) return 22;
  if (result == 0) std::puts("PASS: LPAC scoped writes and reads, protected and cross-profile denial, single-use reservation");
  return result;
}
