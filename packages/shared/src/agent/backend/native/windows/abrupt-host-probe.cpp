// Synthetic supervisor: AppContainer process tree dies when its job owner dies.
// cl /std:c++17 /EHsc /W4 /WX /DUNICODE /D_UNICODE abrupt-host-probe.cpp userenv.lib advapi32.lib
#define _WIN32_WINNT 0x0A00
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <userenv.h>
#include <sddl.h>
#include <string>
#include <vector>
#include <cstdlib>
#include <cstdint>
#include <cstdio>
struct Shared { DWORD leader; DWORD descendant; uintptr_t job; };
static std::wstring path() {
  wchar_t p[32768]; DWORD n = GetModuleFileNameW(nullptr, p, 32768);
  return n && n < 32768 ? std::wstring(p, n) : L"";
}
static HANDLE handle(const wchar_t* text) {
  return reinterpret_cast<HANDLE>(static_cast<uintptr_t>(_wcstoui64(text, nullptr, 10)));
}
static std::vector<wchar_t> environment() {
  DWORD n = GetEnvironmentVariableW(L"LOCALAPPDATA", nullptr, 0);
  if (!n) return {};
  std::vector<wchar_t> value(n);
  DWORD count = GetEnvironmentVariableW(L"LOCALAPPDATA", value.data(), n);
  if (!count || count >= n) return {};
  auto entry = L"LOCALAPPDATA=" + std::wstring(value.data(), count);
  std::vector<wchar_t> block(entry.begin(), entry.end());
  block.push_back(0); block.push_back(0); return block;
}
static bool identity(HANDLE process, HANDLE job, PSID expected) {
  BOOL member = FALSE;
  if (!IsProcessInJob(process, job, &member) || !member || WaitForSingleObject(process, 0) != WAIT_TIMEOUT) return false;
  HANDLE token = nullptr;
  if (!OpenProcessToken(process, TOKEN_QUERY, &token)) return false;
  DWORD n = 0; GetTokenInformation(token, TokenAppContainerSid, nullptr, 0, &n);
  std::vector<unsigned char> data(n);
  bool ok = n && GetTokenInformation(token, TokenAppContainerSid, data.data(), n, &n);
  if (ok) {
    PSID actual = reinterpret_cast<TOKEN_APPCONTAINER_INFORMATION*>(data.data())->TokenAppContainer;
    ok = actual && EqualSid(actual, expected);
  }
  CloseHandle(token); return ok;
}
static int leader() {
  auto exe = path(); auto cmd = L"\"" + exe + L"\" --leaf";
  STARTUPINFOW si{}; si.cb = sizeof(si); PROCESS_INFORMATION pi{};
  if (exe.empty() || !CreateProcessW(exe.c_str(), cmd.data(), nullptr, nullptr, FALSE, CREATE_NO_WINDOW, nullptr, nullptr, &si, &pi)) return 20;
  CloseHandle(pi.hThread); CloseHandle(pi.hProcess); Sleep(60000); return 21;
}
static int host(HANDLE map, HANDLE ready, DWORD supervisorId, const wchar_t* sidText) {
  auto shared = static_cast<Shared*>(MapViewOfFile(map, FILE_MAP_WRITE, 0, 0, sizeof(Shared)));
  PSID sid = nullptr;
  if (!shared || !ConvertStringSidToSidW(sidText, &sid)) return 10;
  HANDLE job = CreateJobObjectW(nullptr, nullptr);
  if (!job) return 11;
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
  limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
  if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof(limits))) return 12;
  SIZE_T n = 0; InitializeProcThreadAttributeList(nullptr, 2, 0, &n);
  std::vector<unsigned char> bytes(n);
  auto attrs = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(bytes.data());
  if (!InitializeProcThreadAttributeList(attrs, 2, 0, &n)) return 13;
  HANDLE jobs[] = { job }; SECURITY_CAPABILITIES caps{}; caps.AppContainerSid = sid;
  if (!UpdateProcThreadAttribute(attrs, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST, jobs, sizeof(jobs), nullptr, nullptr) ||
      !UpdateProcThreadAttribute(attrs, 0, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, &caps, sizeof(caps), nullptr, nullptr)) return 14;
  auto exe = path(); auto cmd = L"\"" + exe + L"\" --leader"; auto env = environment();
  STARTUPINFOEXW si{}; si.StartupInfo.cb = sizeof(si); si.lpAttributeList = attrs;
  PROCESS_INFORMATION pi{};
  BOOL created = !exe.empty() && !env.empty() && CreateProcessW(exe.c_str(), cmd.data(), nullptr, nullptr, FALSE,
    EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW, env.data(), nullptr, &si.StartupInfo, &pi);
  DeleteProcThreadAttributeList(attrs); LocalFree(sid);
  if (!created) return 15;
  CloseHandle(pi.hThread); CloseHandle(pi.hProcess);
  DWORD descendant = 0; ULONGLONG deadline = GetTickCount64() + 10000;
  while (!descendant && GetTickCount64() < deadline) {
    struct { JOBOBJECT_BASIC_PROCESS_ID_LIST list; ULONG_PTR more[15]; } ids{};
    if (!QueryInformationJobObject(job, JobObjectBasicProcessIdList, &ids, sizeof(ids), nullptr)) return 16;
    for (DWORD i = 0; i < ids.list.NumberOfProcessIdsInList; ++i) {
      DWORD id = static_cast<DWORD>(ids.list.ProcessIdList[i]); if (id != pi.dwProcessId) descendant = id;
    }
    if (!descendant) Sleep(50);
  }
  if (!descendant) return 17;
  HANDLE supervisor = OpenProcess(PROCESS_DUP_HANDLE, FALSE, supervisorId), copied = nullptr;
  if (!supervisor || !DuplicateHandle(GetCurrentProcess(), job, supervisor, &copied, JOB_OBJECT_QUERY, FALSE, 0)) return 18;
  CloseHandle(supervisor);
  shared->leader = pi.dwProcessId; shared->descendant = descendant; shared->job = reinterpret_cast<uintptr_t>(copied);
  if (!SetEvent(ready)) return 19;
  Sleep(60000); return 22;
}
int wmain(int argc, wchar_t** argv) {
  if (argc == 2 && std::wstring(argv[1]) == L"--leaf") { Sleep(60000); return 23; }
  if (argc == 2 && std::wstring(argv[1]) == L"--leader") return leader();
  if (argc == 6 && std::wstring(argv[1]) == L"--host") return host(handle(argv[2]), handle(argv[3]), static_cast<DWORD>(_wcstoui64(argv[4], nullptr, 10)), argv[5]);
  if (argc != 1) return 2;
  auto name = L"Muskeg.AbruptProbe." + std::to_wstring(GetCurrentProcessId()) + L"." + std::to_wstring(GetTickCount64());
  PSID sid = nullptr; if (FAILED(CreateAppContainerProfile(name.c_str(), name.c_str(), L"Synthetic supervisor", nullptr, 0, &sid))) return 3;
  LPWSTR sidText = nullptr; if (!ConvertSidToStringSidW(sid, &sidText)) return 4;
  SECURITY_ATTRIBUTES sa{}; sa.nLength = sizeof(sa); sa.bInheritHandle = TRUE;
  HANDLE map = CreateFileMappingW(INVALID_HANDLE_VALUE, &sa, PAGE_READWRITE, 0, sizeof(Shared), nullptr);
  HANDLE ready = CreateEventW(&sa, TRUE, FALSE, nullptr);
  if (!map || !ready) return 5;
  auto shared = static_cast<Shared*>(MapViewOfFile(map, FILE_MAP_READ, 0, 0, sizeof(Shared)));
  if (!shared) return 6;
  auto exe = path();
  auto cmd = L"\"" + exe + L"\" --host " + std::to_wstring(reinterpret_cast<uintptr_t>(map)) + L" " + std::to_wstring(reinterpret_cast<uintptr_t>(ready)) + L" " + std::to_wstring(GetCurrentProcessId()) + L" " + sidText;
  STARTUPINFOW si{}; si.cb = sizeof(si); PROCESS_INFORMATION pi{};
  if (exe.empty() || !CreateProcessW(exe.c_str(), cmd.data(), nullptr, nullptr, TRUE, CREATE_NO_WINDOW, nullptr, nullptr, &si, &pi)) return 7;
  CloseHandle(pi.hThread);
  int result = 8;
  if (WaitForSingleObject(ready, 15000) == WAIT_OBJECT_0) {
    HANDLE job = reinterpret_cast<HANDLE>(shared->job);
    HANDLE first = OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, shared->leader);
    HANDLE second = OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, shared->descendant);
    bool verified = first && second && identity(first, job, sid) && identity(second, job, sid);
    CloseHandle(job); // The supervisor must not keep the job alive across host death.
    if (verified && TerminateProcess(pi.hProcess, 42) && WaitForSingleObject(pi.hProcess, 5000) == WAIT_OBJECT_0 &&
        WaitForSingleObject(first, 5000) == WAIT_OBJECT_0 && WaitForSingleObject(second, 5000) == WAIT_OBJECT_0) result = 0;
    if (first) CloseHandle(first);
    if (second) CloseHandle(second);
  }
  if (result) { TerminateProcess(pi.hProcess, 1); WaitForSingleObject(pi.hProcess, 5000); }
  CloseHandle(pi.hProcess); UnmapViewOfFile(shared); CloseHandle(ready); CloseHandle(map);
  LocalFree(sidText); FreeSid(sid);
  if (FAILED(DeleteAppContainerProfile(name.c_str())) && !result) result = 9;
  if (result) std::fwprintf(stderr, L"abrupt-host probe failed: %d error: %lu\n", result, GetLastError());
  return result;
}
