// Synthetic filesystem isolation fixture; not a product launcher.
// cl /std:c++17 /EHsc /W4 /WX /DUNICODE /D_UNICODE filesystem-probe.cpp userenv.lib advapi32.lib
#define _WIN32_WINNT 0x0A00
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <userenv.h>
#include <aclapi.h>
#include <cstdio>
#include <string>
#include <vector>

static bool touch(const std::wstring& path, DWORD access, DWORD disposition) {
  HANDLE h = CreateFileW(path.c_str(), access, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
    nullptr, disposition, FILE_ATTRIBUTE_NORMAL, nullptr);
  if (h == INVALID_HANDLE_VALUE) return false;
  CloseHandle(h); return true;
}
static bool denied(const std::wstring& path, DWORD access) {
  HANDLE h = CreateFileW(path.c_str(), access, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
    nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
  if (h != INVALID_HANDLE_VALUE) { CloseHandle(h); return false; }
  return GetLastError() == ERROR_ACCESS_DENIED;
}
static std::vector<wchar_t> environment() {
  DWORD n = GetEnvironmentVariableW(L"LOCALAPPDATA", nullptr, 0);
  if (!n) return {};
  std::vector<wchar_t> value(n);
  DWORD copied = GetEnvironmentVariableW(L"LOCALAPPDATA", value.data(), n);
  if (!copied || copied >= n) return {};
  std::wstring entry = L"LOCALAPPDATA=" + std::wstring(value.data(), copied);
  std::vector<wchar_t> block(entry.begin(), entry.end());
  block.push_back(0); block.push_back(0); return block;
}
static int child(const std::wstring& root) {
  const auto workspace = root + L"\\workspace\\";
  if (!touch(workspace + L"read.txt", GENERIC_READ, OPEN_EXISTING)) return 20;
  if (!touch(workspace + L"write.txt", GENERIC_WRITE, CREATE_NEW)) return 21;
  if (!denied(root + L"\\protected\\secret.txt", GENERIC_READ)) return 22;
  if (!denied(root + L"\\protected\\secret.txt", GENERIC_WRITE)) return 23;
  if (!denied(root + L"\\profile\\credential.txt", GENERIC_READ)) return 24;
  if (!denied(root + L"\\profile\\credential.txt", GENERIC_WRITE)) return 25;
  return 0;
}
int wmain(int argc, wchar_t** argv) {
  if (argc == 3 && std::wstring(argv[1]) == L"--child") return child(argv[2]);
  if (argc != 1) return 2;
  wchar_t tmp[MAX_PATH], exe[32768];
  DWORD tn = GetTempPathW(MAX_PATH, tmp), en = GetModuleFileNameW(nullptr, exe, 32768);
  if (!tn || tn >= MAX_PATH || !en || en >= 32768) return 3;
  std::wstring root = std::wstring(tmp) + L"muskeg-fs-probe-" + std::to_wstring(GetCurrentProcessId()) + L"-" + std::to_wstring(GetTickCount64());
  std::wstring workspace = root + L"\\workspace", protectedDir = root + L"\\protected", profile = root + L"\\profile";
  if (!CreateDirectoryW(root.c_str(), nullptr) || !CreateDirectoryW(workspace.c_str(), nullptr) ||
      !CreateDirectoryW(protectedDir.c_str(), nullptr) || !CreateDirectoryW(profile.c_str(), nullptr)) return 4;
  if (!touch(workspace + L"\\read.txt", GENERIC_WRITE, CREATE_NEW) ||
      !touch(protectedDir + L"\\secret.txt", GENERIC_WRITE, CREATE_NEW) ||
      !touch(profile + L"\\credential.txt", GENERIC_WRITE, CREATE_NEW)) return 5;
  std::wstring name = L"Muskeg.FsProbe." + std::to_wstring(GetCurrentProcessId()) + L"." + std::to_wstring(GetTickCount64());
  PSID sid = nullptr;
  HRESULT hr = CreateAppContainerProfile(name.c_str(), name.c_str(), L"Synthetic filesystem probe", nullptr, 0, &sid);
  if (FAILED(hr)) return 6;
  int result = 7;
  EXPLICIT_ACCESSW grant{};
  grant.grfAccessPermissions = FILE_GENERIC_READ | FILE_GENERIC_WRITE | FILE_GENERIC_EXECUTE | DELETE;
  grant.grfAccessMode = GRANT_ACCESS;
  grant.grfInheritance = SUB_CONTAINERS_AND_OBJECTS_INHERIT;
  grant.Trustee.TrusteeForm = TRUSTEE_IS_SID;
  grant.Trustee.TrusteeType = TRUSTEE_IS_WELL_KNOWN_GROUP;
  grant.Trustee.ptstrName = static_cast<LPWSTR>(sid);
  PACL oldAcl = nullptr, newAcl = nullptr;
  PSECURITY_DESCRIPTOR descriptor = nullptr;
  DWORD error = GetNamedSecurityInfoW(workspace.data(), SE_FILE_OBJECT, DACL_SECURITY_INFORMATION,
    nullptr, nullptr, &oldAcl, nullptr, &descriptor);
  if (error == ERROR_SUCCESS) error = SetEntriesInAclW(1, &grant, oldAcl, &newAcl);
  if (error == ERROR_SUCCESS) error = SetNamedSecurityInfoW(workspace.data(), SE_FILE_OBJECT, DACL_SECURITY_INFORMATION,
    nullptr, nullptr, newAcl, nullptr);
  if (newAcl) LocalFree(newAcl);
  if (descriptor) LocalFree(descriptor);
  if (error != ERROR_SUCCESS) std::fwprintf(stderr, L"workspace grant failed: %lu\n", error);
  if (error == ERROR_SUCCESS) {
    SIZE_T size = 0; InitializeProcThreadAttributeList(nullptr, 1, 0, &size);
    std::vector<unsigned char> bytes(size);
    auto attrs = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(bytes.data());
    if (InitializeProcThreadAttributeList(attrs, 1, 0, &size)) {
      SECURITY_CAPABILITIES caps{}; caps.AppContainerSid = sid;
      if (UpdateProcThreadAttribute(attrs, 0, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, &caps, sizeof(caps), nullptr, nullptr)) {
        auto env = environment();
        auto command = L"\"" + std::wstring(exe) + L"\" --child \"" + root + L"\"";
        STARTUPINFOEXW si{}; si.StartupInfo.cb = sizeof(si); si.lpAttributeList = attrs;
        PROCESS_INFORMATION pi{};
        if (!env.empty() && CreateProcessW(exe, command.data(), nullptr, nullptr, FALSE,
            EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW,
            env.data(), workspace.c_str(), &si.StartupInfo, &pi)) {
          if (WaitForSingleObject(pi.hProcess, 10000) == WAIT_OBJECT_0) {
            DWORD code = 0; if (GetExitCodeProcess(pi.hProcess, &code)) result = static_cast<int>(code);
          } else { TerminateProcess(pi.hProcess, 1); WaitForSingleObject(pi.hProcess, 5000); }
          CloseHandle(pi.hThread); CloseHandle(pi.hProcess);
        } else std::fwprintf(stderr, L"CreateProcess failed: %lu\n", GetLastError());
      }
      DeleteProcThreadAttributeList(attrs);
    }
  }
  FreeSid(sid);
  if (FAILED(DeleteAppContainerProfile(name.c_str())) && !result) result = 8;
  // All files are freshly created synthetic fixtures, scoped to this unique directory.
  DeleteFileW((workspace + L"\\write.txt").c_str()); DeleteFileW((workspace + L"\\read.txt").c_str());
  DeleteFileW((protectedDir + L"\\secret.txt").c_str()); DeleteFileW((profile + L"\\credential.txt").c_str());
  RemoveDirectoryW(workspace.c_str()); RemoveDirectoryW(protectedDir.c_str()); RemoveDirectoryW(profile.c_str()); RemoveDirectoryW(root.c_str());
  if (result) std::fwprintf(stderr, L"filesystem probe failed: %d\n", result);
  return result;
}
