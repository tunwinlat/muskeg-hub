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

static std::vector<wchar_t> profileEnvironment() {
  DWORD size = GetEnvironmentVariableW(L"LOCALAPPDATA", nullptr, 0);
  if (!size) return {};
  std::vector<wchar_t> value(size);
  DWORD copied = GetEnvironmentVariableW(L"LOCALAPPDATA", value.data(), size);
  if (!copied || copied >= size) return {};
  std::wstring entry = L"LOCALAPPDATA=" + std::wstring(value.data(), copied);
  std::vector<wchar_t> block(entry.begin(), entry.end());
  block.push_back(L'\0');
  block.push_back(L'\0');
  return block;
}

static bool checked(BOOL ok, const wchar_t* stage) {
  if (!ok) { DWORD error = GetLastError(); std::fwprintf(stderr, L"%ls failed: %lu\n", stage, error); }
  return ok != FALSE;
}

static DWORD remaining(ULONGLONG deadline) {
  ULONGLONG now = GetTickCount64();
  return now >= deadline ? 0 : static_cast<DWORD>(deadline - now);
}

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
  if (GetEnvironmentVariableW(L"MUSKEG_SYNTHETIC_SECRET", nullptr, 0) != 0 || GetLastError() != ERROR_ENVVAR_NOT_FOUND) return 25;
  auto cmd = L"\"" + path + L"\" --leaf";
  STARTUPINFOW si{};
  si.cb = sizeof(si);
  PROCESS_INFORMATION pi{};
  auto escapeCmd = cmd;
  PROCESS_INFORMATION escaped{};
  if (CreateProcessW(path.c_str(), escapeCmd.data(), nullptr, nullptr, FALSE,
      CREATE_NO_WINDOW | CREATE_BREAKAWAY_FROM_JOB, nullptr, cwd.c_str(), &si, &escaped)) {
    TerminateProcess(escaped.hProcess, 1);
    WaitForSingleObject(escaped.hProcess, 5000);
    CloseHandle(escaped.hThread); CloseHandle(escaped.hProcess); return 26;
  }
  if (GetLastError() != ERROR_ACCESS_DENIED) return 27;
  if (!CreateProcessW(path.c_str(), cmd.data(), nullptr, nullptr, FALSE, CREATE_NO_WINDOW,
      nullptr, cwd.c_str(), &si, &pi)) return 21;
  CloseHandle(pi.hThread);
  Handle leaf(pi.hProcess);
  return WaitForSingleObject(leaf.value, 60000) == WAIT_OBJECT_0 ? 22 : 23;
}

// 0: close job; 1: leader exits first; 2: explicit cancellation.
static int run_case(PSID expectedSid, int mode) {
  const ULONGLONG deadline = GetTickCount64() + 15000;
  Handle job(CreateJobObjectW(nullptr, nullptr));
  if (!job.value) { DWORD error = GetLastError(); std::fwprintf(stderr, L"CreateJobObject failed: %lu\n", error); return 30; }
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
  limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
  if (!checked(SetInformationJobObject(job.value, JobObjectExtendedLimitInformation, &limits, sizeof(limits)), L"SetInformationJobObject")) return 31;
  SIZE_T size = 0;
  InitializeProcThreadAttributeList(nullptr, 2, 0, &size);
  std::vector<unsigned char> bytes(size);
  auto attrs = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(bytes.data());
  if (!checked(InitializeProcThreadAttributeList(attrs, 2, 0, &size), L"InitializeProcThreadAttributeList")) return 32;
  SECURITY_CAPABILITIES security{};
  security.AppContainerSid = expectedSid;
  HANDLE jobs[] = { job.value };
  bool configured = checked(UpdateProcThreadAttribute(attrs, 0, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
    &security, sizeof(security), nullptr, nullptr), L"UpdateProcThreadAttribute(security)") && checked(UpdateProcThreadAttribute(attrs, 0,
    PROC_THREAD_ATTRIBUTE_JOB_LIST, jobs, sizeof(jobs), nullptr, nullptr), L"UpdateProcThreadAttribute(job)");
  const auto path = executable();
  const auto cwd = directory(path);
  auto cmd = L"\"" + path + L"\" --tree";
  STARTUPINFOEXW si{};
  si.StartupInfo.cb = sizeof(si);
  si.lpAttributeList = attrs;
  PROCESS_INFORMATION pi{};
  auto env = profileEnvironment();
  if (env.empty()) { DeleteProcThreadAttributeList(attrs); std::fwprintf(stderr, L"LOCALAPPDATA unavailable\n"); return 33; }
  bool created = configured && !path.empty() && !cwd.empty() && CreateProcessW(path.c_str(), cmd.data(),
    nullptr, nullptr, FALSE, EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED | CREATE_NO_WINDOW |
    CREATE_UNICODE_ENVIRONMENT, env.data(), cwd.c_str(), &si.StartupInfo, &pi);
  DWORD creationError = created ? ERROR_SUCCESS : GetLastError();
  DeleteProcThreadAttributeList(attrs);
  if (!created) { std::fwprintf(stderr, L"create failed: %lu\n", creationError); return 33; }
  Handle process(pi.hProcess), thread(pi.hThread), token;
  BOOL inOwnedJob = FALSE;
  DWORD needed = 0;
  if (!checked(OpenProcessToken(process.value, TOKEN_QUERY, &token.value), L"OpenProcessToken(child)")) {
    TerminateProcess(process.value, 1); WaitForSingleObject(process.value, remaining(deadline)); return 34;
  }
  GetTokenInformation(token.value, TokenAppContainerSid, nullptr, 0, &needed);
  std::vector<unsigned char> tokenData(needed);
  bool identity = needed && checked(GetTokenInformation(token.value, TokenAppContainerSid, tokenData.data(), needed, &needed), L"GetTokenInformation(AppContainerSid)");
  if (identity) {
    PSID actual = reinterpret_cast<TOKEN_APPCONTAINER_INFORMATION*>(tokenData.data())->TokenAppContainer;
    identity = actual && EqualSid(actual, expectedSid);
    if (!identity) std::fwprintf(stderr, L"AppContainer SID mismatch\n");
  }
  bool membership = identity && checked(IsProcessInJob(process.value, job.value, &inOwnedJob), L"IsProcessInJob(leader)") && inOwnedJob;
  if (identity && !membership) std::fwprintf(stderr, L"leader not in owned job\n");
  bool resumed = false;
  if (membership) {
    DWORD previous = ResumeThread(thread.value);
    if (previous == DWORD(-1)) { DWORD error = GetLastError(); std::fwprintf(stderr, L"ResumeThread failed: %lu\n", error); }
    else resumed = true;
  }
  if (!resumed) {
    TerminateProcess(process.value, 1);
    TerminateJobObject(job.value, 1);
    WaitForSingleObject(process.value, remaining(deadline));
    return 35;
  }
  Handle descendant;
  while (remaining(deadline) && !descendant.value) {
    struct { JOBOBJECT_BASIC_PROCESS_ID_LIST list; ULONG_PTR extra[15]; } members{};
    if (checked(QueryInformationJobObject(job.value, JobObjectBasicProcessIdList, &members, sizeof(members), nullptr), L"QueryInformationJobObject(process list)")) {
      for (DWORD i = 0; i < members.list.NumberOfProcessIdsInList; ++i) {
        DWORD id = static_cast<DWORD>(members.list.ProcessIdList[i]);
        if (id != pi.dwProcessId) {
          descendant.value = OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, id);
          if (!descendant.value) { DWORD error = GetLastError(); std::fwprintf(stderr, L"OpenProcess(descendant) failed: %lu\n", error); }
        }
      }
    }
    if (!descendant.value) Sleep(100);
  }
  if (!descendant.value) { std::fwprintf(stderr, L"descendant discovery timed out\n"); TerminateJobObject(job.value, 1); WaitForSingleObject(process.value, remaining(deadline)); return 36; }
  BOOL descendantInJob = FALSE;
  if (!checked(IsProcessInJob(descendant.value, job.value, &descendantInJob), L"IsProcessInJob(descendant)") ||
      !descendantInJob || WaitForSingleObject(descendant.value, 0) != WAIT_TIMEOUT) {
    std::fwprintf(stderr, L"descendant is not live in owned job\n"); TerminateJobObject(job.value, 1); return 41;
  }
  Handle descendantToken;
  DWORD descendantSize = 0;
  if (!checked(OpenProcessToken(descendant.value, TOKEN_QUERY, &descendantToken.value), L"OpenProcessToken(descendant)")) return 44;
  GetTokenInformation(descendantToken.value, TokenAppContainerSid, nullptr, 0, &descendantSize);
  std::vector<unsigned char> descendantData(descendantSize);
  if (!descendantSize || !checked(GetTokenInformation(descendantToken.value, TokenAppContainerSid, descendantData.data(), descendantSize, &descendantSize), L"GetTokenInformation(descendant SID)")) return 45;
  PSID descendantSid = reinterpret_cast<TOKEN_APPCONTAINER_INFORMATION*>(descendantData.data())->TokenAppContainer;
  if (!descendantSid || !EqualSid(descendantSid, expectedSid)) return 46;
  if (mode == 1 && (!checked(TerminateProcess(process.value, 7), L"TerminateProcess(leader)") || WaitForSingleObject(process.value, remaining(deadline)) != WAIT_OBJECT_0)) {
    TerminateJobObject(job.value, 1); return 37;
  }
  DWORD exitCode = 0;
  if (mode == 1 && (!checked(GetExitCodeProcess(process.value, &exitCode), L"GetExitCodeProcess(leader)") || exitCode != 7)) return 42;
  if (mode == 2) {
    if (!checked(TerminateJobObject(job.value, 8), L"TerminateJobObject(cancel)") || WaitForSingleObject(process.value, remaining(deadline)) != WAIT_OBJECT_0 ||
        WaitForSingleObject(descendant.value, remaining(deadline)) != WAIT_OBJECT_0) return 39;
    if (!checked(GetExitCodeProcess(process.value, &exitCode), L"GetExitCodeProcess(cancel leader)") || exitCode != 8 ||
        !checked(GetExitCodeProcess(descendant.value, &exitCode), L"GetExitCodeProcess(cancel descendant)") || exitCode != 8) return 43;
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION accounting{};
    if (!checked(QueryInformationJobObject(job.value, JobObjectBasicAccountingInformation, &accounting, sizeof(accounting), nullptr), L"QueryInformationJobObject(accounting)") ||
        accounting.ActiveProcesses != 0) return 40;
  }
  CloseHandle(job.value);
  job.value = nullptr;
  if (WaitForSingleObject(process.value, remaining(deadline)) != WAIT_OBJECT_0 ||
      WaitForSingleObject(descendant.value, remaining(deadline)) != WAIT_OBJECT_0) return 38;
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
  if (!SetEnvironmentVariableW(L"MUSKEG_SYNTHETIC_SECRET", L"synthetic-only")) {
    FreeSid(sid); DeleteAppContainerProfile(name.c_str()); return 5;
  }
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
