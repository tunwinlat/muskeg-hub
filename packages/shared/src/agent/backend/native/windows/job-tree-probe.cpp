// Synthetic process-tree test only. Never accepts executable or directory arguments.
// cl /std:c++17 /EHsc /W4 /WX /DUNICODE /D_UNICODE job-tree-probe.cpp userenv.lib advapi32.lib
#define _WIN32_WINNT 0x0A00
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <userenv.h>
#include <cstdio>
#include <string>
#include <vector>

struct Handle {
  HANDLE value = nullptr;
  explicit Handle(HANDLE h = nullptr) : value(h) {}
  ~Handle() { if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value); }
  Handle(const Handle&) = delete;
  Handle& operator=(const Handle&) = delete;
};

static std::wstring executable() {
  wchar_t path[32768];
  DWORD n = GetModuleFileNameW(nullptr, path, 32768);
  return n && n < 32768 ? std::wstring(path, n) : L"";
}

static std::wstring directory(const std::wstring& path) {
  auto pos = path.find_last_of(L"\\/");
  return pos == std::wstring::npos ? L"" : path.substr(0, pos);
}

static int tree() {
  const auto path = executable();
  const auto cwd = directory(path);
  if (path.empty() || cwd.empty()) return 20;
  auto cmd = L"\"" + path + L"\" --leaf";
  STARTUPINFOW si{};
  si.cb = sizeof(si);
  PROCESS_INFORMATION pi{};
  if (!CreateProcessW(path.c_str(), cmd.data(), nullptr, nullptr, FALSE, CREATE_NO_WINDOW,
      nullptr, cwd.c_str(), &si, &pi)) return 21;
  CloseHandle(pi.hThread);
  Handle leaf(pi.hProcess);
  return WaitForSingleObject(leaf.value, 60000) == WAIT_OBJECT_0 ? 22 : 23;
}

// 0: close job; 1: leader exits first; 2: explicit cancellation.
static int run_case(PSID expectedSid, int mode) {
  Handle job(CreateJobObjectW(nullptr, nullptr));
  if (!job.value) return 30;
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
  limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
  if (!SetInformationJobObject(job.value, JobObjectExtendedLimitInformation, &limits, sizeof(limits))) return 31;
  SIZE_T size = 0;
  InitializeProcThreadAttributeList(nullptr, 2, 0, &size);
  std::vector<unsigned char> bytes(size);
  auto attrs = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(bytes.data());
  if (!InitializeProcThreadAttributeList(attrs, 2, 0, &size)) return 32;
  SECURITY_CAPABILITIES security{};
  security.AppContainerSid = expectedSid;
  HANDLE jobs[] = { job.value };
  bool configured = UpdateProcThreadAttribute(attrs, 0, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
    &security, sizeof(security), nullptr, nullptr) && UpdateProcThreadAttribute(attrs, 0,
    PROC_THREAD_ATTRIBUTE_JOB_LIST, jobs, sizeof(jobs), nullptr, nullptr);
  const auto path = executable();
  const auto cwd = directory(path);
  auto cmd = L"\"" + path + L"\" --tree";
  STARTUPINFOEXW si{};
  si.StartupInfo.cb = sizeof(si);
  si.lpAttributeList = attrs;
  PROCESS_INFORMATION pi{};
  wchar_t env[] = { L'\0', L'\0' };
  bool created = configured && !path.empty() && !cwd.empty() && CreateProcessW(path.c_str(), cmd.data(),
    nullptr, nullptr, FALSE, EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED | CREATE_NO_WINDOW |
    CREATE_UNICODE_ENVIRONMENT, env, cwd.c_str(), &si.StartupInfo, &pi);
  DWORD creationError = created ? ERROR_SUCCESS : GetLastError();
  DeleteProcThreadAttributeList(attrs);
  if (!created) { std::fwprintf(stderr, L"create failed: %lu\n", creationError); return 33; }
  Handle process(pi.hProcess), thread(pi.hThread), token;
  BOOL inOwnedJob = FALSE;
  DWORD needed = 0;
  if (!OpenProcessToken(process.value, TOKEN_QUERY, &token.value)) { TerminateJobObject(job.value, 1); return 34; }
  GetTokenInformation(token.value, TokenAppContainerSid, nullptr, 0, &needed);
  std::vector<unsigned char> tokenData(needed);
  if (!needed || !GetTokenInformation(token.value, TokenAppContainerSid, tokenData.data(), needed, &needed) ||
      !reinterpret_cast<TOKEN_APPCONTAINER_INFORMATION*>(tokenData.data())->TokenAppContainer ||
      !EqualSid(reinterpret_cast<TOKEN_APPCONTAINER_INFORMATION*>(tokenData.data())->TokenAppContainer, expectedSid) ||
      !IsProcessInJob(process.value, job.value, &inOwnedJob) || !inOwnedJob || ResumeThread(thread.value) == DWORD(-1)) {
    TerminateJobObject(job.value, 1);
    WaitForSingleObject(process.value, 10000);
    return 35;
  }
  Handle descendant;
  for (int attempt = 0; attempt < 100 && !descendant.value; ++attempt) {
    struct { JOBOBJECT_BASIC_PROCESS_ID_LIST list; ULONG_PTR extra[15]; } members{};
    if (QueryInformationJobObject(job.value, JobObjectBasicProcessIdList, &members, sizeof(members), nullptr)) {
      for (DWORD i = 0; i < members.list.NumberOfProcessIdsInList; ++i) {
        DWORD id = static_cast<DWORD>(members.list.ProcessIdList[i]);
        if (id != pi.dwProcessId) descendant.value = OpenProcess(SYNCHRONIZE, FALSE, id);
      }
    }
    if (!descendant.value) Sleep(100);
  }
  if (!descendant.value) { TerminateJobObject(job.value, 1); WaitForSingleObject(process.value, 10000); return 36; }
  if (mode == 1 && (!TerminateProcess(process.value, 7) || WaitForSingleObject(process.value, 10000) != WAIT_OBJECT_0)) {
    TerminateJobObject(job.value, 1); return 37;
  }
  if (mode == 2) {
    if (!TerminateJobObject(job.value, 8) || WaitForSingleObject(process.value, 10000) != WAIT_OBJECT_0 ||
        WaitForSingleObject(descendant.value, 10000) != WAIT_OBJECT_0) return 39;
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION accounting{};
    if (!QueryInformationJobObject(job.value, JobObjectBasicAccountingInformation, &accounting, sizeof(accounting), nullptr) ||
        accounting.ActiveProcesses != 0) return 40;
  }
  CloseHandle(job.value);
  job.value = nullptr;
  if (WaitForSingleObject(process.value, 10000) != WAIT_OBJECT_0 ||
      WaitForSingleObject(descendant.value, 10000) != WAIT_OBJECT_0) return 38;
  return 0;
}

int wmain(int argc, wchar_t** argv) {
  if (argc == 2 && std::wstring(argv[1]) == L"--tree") return tree();
  if (argc == 2 && std::wstring(argv[1]) == L"--leaf") { Sleep(60000); return 24; }
  if (argc != 1) return 2;
  auto name = L"Muskeg.TreeProbe." + std::to_wstring(GetCurrentProcessId()) + L"." + std::to_wstring(GetTickCount64());
  PSID sid = nullptr;
  HRESULT hr = CreateAppContainerProfile(name.c_str(), name.c_str(), L"Job tree probe", nullptr, 0, &sid);
  if (FAILED(hr)) { std::fwprintf(stderr, L"profile failed: 0x%08lx\n", static_cast<unsigned long>(hr)); return 3; }
  int first = run_case(sid, 0);
  int second = first == 0 ? run_case(sid, 1) : 0;
  int third = first == 0 && second == 0 ? run_case(sid, 2) : 0;
  FreeSid(sid);
  HRESULT cleanup = DeleteAppContainerProfile(name.c_str());
  if (FAILED(cleanup)) std::fwprintf(stderr, L"profile cleanup failed: 0x%08lx\n", static_cast<unsigned long>(cleanup));
  if (first || second || third) {
    std::fwprintf(stderr, L"tree cases failed: %d, %d, %d\n", first, second, third);
    return first ? first : second ? second : third;
  }
  return FAILED(cleanup) ? 4 : 0;
}
