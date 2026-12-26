// Synthetic trusted-supervisor test for kill-on-close after abrupt host death.
// cl /std:c++17 /EHsc /W4 /WX /DUNICODE /D_UNICODE abrupt-host-probe.cpp
#define _WIN32_WINNT 0x0A00
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <string>
#include <vector>
#include <cstdlib>
#include <cstdint>
#include <cstdio>
static std::wstring path() {
  wchar_t p[32768]; DWORD n = GetModuleFileNameW(nullptr, p, 32768);
  return n && n < 32768 ? std::wstring(p, n) : L"";
}
static HANDLE handle(const wchar_t* text) {
  return reinterpret_cast<HANDLE>(static_cast<uintptr_t>(_wcstoui64(text, nullptr, 10)));
}
static int host(HANDLE map, HANDLE ready) {
  auto shared = static_cast<DWORD*>(MapViewOfFile(map, FILE_MAP_WRITE, 0, 0, sizeof(DWORD)));
  if (!shared) return 10;
  HANDLE job = CreateJobObjectW(nullptr, nullptr);
  if (!job) return 11;
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
  limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
  if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof(limits))) return 12;
  SIZE_T n = 0; InitializeProcThreadAttributeList(nullptr, 1, 0, &n);
  std::vector<unsigned char> bytes(n);
  auto attrs = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(bytes.data());
  if (!InitializeProcThreadAttributeList(attrs, 1, 0, &n)) return 13;
  HANDLE jobs[] = { job };
  if (!UpdateProcThreadAttribute(attrs, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST, jobs, sizeof(jobs), nullptr, nullptr)) return 14;
  auto exe = path(); auto cmd = L"\"" + exe + L"\" --leaf";
  STARTUPINFOEXW si{}; si.StartupInfo.cb = sizeof(si); si.lpAttributeList = attrs;
  PROCESS_INFORMATION pi{};
  BOOL created = !exe.empty() && CreateProcessW(exe.c_str(), cmd.data(), nullptr, nullptr, FALSE,
    EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW, nullptr, nullptr, &si.StartupInfo, &pi);
  DeleteProcThreadAttributeList(attrs);
  if (!created) return 15;
  CloseHandle(pi.hThread); CloseHandle(pi.hProcess);
  *shared = pi.dwProcessId;
  if (!SetEvent(ready)) return 16;
  Sleep(60000); return 17;
}
int wmain(int argc, wchar_t** argv) {
  if (argc == 2 && std::wstring(argv[1]) == L"--leaf") { Sleep(60000); return 18; }
  if (argc == 4 && std::wstring(argv[1]) == L"--host") return host(handle(argv[2]), handle(argv[3]));
  if (argc != 1) return 2;
  SECURITY_ATTRIBUTES sa{}; sa.nLength = sizeof(sa); sa.bInheritHandle = TRUE;
  HANDLE map = CreateFileMappingW(INVALID_HANDLE_VALUE, &sa, PAGE_READWRITE, 0, sizeof(DWORD), nullptr);
  HANDLE ready = CreateEventW(&sa, TRUE, FALSE, nullptr);
  if (!map || !ready) return 3;
  auto shared = static_cast<DWORD*>(MapViewOfFile(map, FILE_MAP_READ, 0, 0, sizeof(DWORD)));
  if (!shared) return 4;
  auto exe = path();
  auto cmd = L"\"" + exe + L"\" --host " + std::to_wstring(reinterpret_cast<uintptr_t>(map)) + L" " + std::to_wstring(reinterpret_cast<uintptr_t>(ready));
  STARTUPINFOW si{}; si.cb = sizeof(si); PROCESS_INFORMATION pi{};
  if (exe.empty() || !CreateProcessW(exe.c_str(), cmd.data(), nullptr, nullptr, TRUE, CREATE_NO_WINDOW, nullptr, nullptr, &si, &pi)) return 5;
  CloseHandle(pi.hThread);
  int result = 6;
  if (WaitForSingleObject(ready, 10000) == WAIT_OBJECT_0) {
    HANDLE leaf = OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, *shared);
    if (leaf) {
      if (WaitForSingleObject(leaf, 0) == WAIT_TIMEOUT && TerminateProcess(pi.hProcess, 42) &&
          WaitForSingleObject(pi.hProcess, 5000) == WAIT_OBJECT_0 && WaitForSingleObject(leaf, 5000) == WAIT_OBJECT_0) result = 0;
      CloseHandle(leaf);
    }
  }
  if (result) { TerminateProcess(pi.hProcess, 1); WaitForSingleObject(pi.hProcess, 5000); }
  CloseHandle(pi.hProcess); UnmapViewOfFile(shared); CloseHandle(ready); CloseHandle(map);
  if (result) std::fwprintf(stderr, L"abrupt-host probe failed: %d error: %lu\n", result, GetLastError());
  return result;
}
