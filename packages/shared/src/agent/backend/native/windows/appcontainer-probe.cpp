// Synthetic Windows isolation probe. Not a provider launcher and not wired into Hub.
// Build with MSVC: cl /std:c++17 /EHsc /W4 /WX /DUNICODE /D_UNICODE appcontainer-probe.cpp userenv.lib advapi32.lib
#define _WIN32_WINNT 0x0A00
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <userenv.h>
#include <cstdio>
#include <string>
#include <vector>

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

static int child() {
  HANDLE token = nullptr;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return 21;
  DWORD appContainer = 0, length = 0;
  BOOL ok = GetTokenInformation(token, TokenIsAppContainer, &appContainer, sizeof(appContainer), &length);
  CloseHandle(token);
  if (!ok || appContainer != 1) return 22;
  BOOL inJob = FALSE;
  if (!IsProcessInJob(GetCurrentProcess(), nullptr, &inJob) || !inJob) return 23;
  return 0;
}

int wmain(int argc, wchar_t** argv) {
  if (argc == 2 && std::wstring(argv[1]) == L"--child") return child();
  if (argc != 1) return 2;

  SYSTEM_INFO info{};
  GetNativeSystemInfo(&info);
  DWORD session = 0;
  if (!checked(ProcessIdToSessionId(GetCurrentProcessId(), &session), L"ProcessIdToSessionId")) return 7;
  HANDLE hostToken = nullptr;
  if (!checked(OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &hostToken), L"OpenProcessToken(host)")) return 7;
  TOKEN_ELEVATION elevation{};
  DWORD tokenLength = 0;
  BOOL gotElevation = GetTokenInformation(hostToken, TokenElevation, &elevation, sizeof(elevation), &tokenLength);
  DWORD elevationError = gotElevation ? ERROR_SUCCESS : GetLastError();
  CloseHandle(hostToken);
  if (!gotElevation) { std::fwprintf(stderr, L"TokenElevation failed: %lu\n", elevationError); return 7; }
  std::fwprintf(stderr, L"preflight architecture=%u session=%lu elevated=%lu\n",
    static_cast<unsigned>(info.wProcessorArchitecture), session, elevation.TokenIsElevated);

  // The probe owns a unique disposable profile; it never reuses an existing SID.
  const std::wstring name = L"Muskeg.Probe." + std::to_wstring(GetCurrentProcessId()) + L"." + std::to_wstring(GetTickCount64());
  PSID sid = nullptr;
  HRESULT hr = CreateAppContainerProfile(name.c_str(), name.c_str(), L"Isolation probe", nullptr, 0, &sid);
  if (FAILED(hr)) { std::fwprintf(stderr, L"CreateAppContainerProfile: 0x%08lx\n", static_cast<unsigned long>(hr)); return 3; }
  int result = 4;
  HANDLE job = CreateJobObjectW(nullptr, nullptr);
  if (!job) { DWORD error = GetLastError(); std::fwprintf(stderr, L"CreateJobObject failed: %lu\n", error); }
  LPPROC_THREAD_ATTRIBUTE_LIST attrs = nullptr;
  PROCESS_INFORMATION pi{};
  if (job) {
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if (checked(SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof(limits)), L"SetInformationJobObject")) {
      SIZE_T size = 0;
      InitializeProcThreadAttributeList(nullptr, 2, 0, &size);
      std::vector<unsigned char> storage(size);
      attrs = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(storage.data());
      if (checked(InitializeProcThreadAttributeList(attrs, 2, 0, &size), L"InitializeProcThreadAttributeList")) {
        SECURITY_CAPABILITIES capabilities{};
        capabilities.AppContainerSid = sid;
        HANDLE jobs[] = { job };
        if (checked(UpdateProcThreadAttribute(attrs, 0, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, &capabilities, sizeof(capabilities), nullptr, nullptr), L"UpdateProcThreadAttribute(security)") &&
            checked(UpdateProcThreadAttribute(attrs, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST, jobs, sizeof(jobs), nullptr, nullptr), L"UpdateProcThreadAttribute(job)")) {
          wchar_t executable[32768];
          DWORD count = GetModuleFileNameW(nullptr, executable, 32768);
          if (count && count < 32768) {
            std::wstring command = L"\"" + std::wstring(executable) + L"\" --child";
            STARTUPINFOEXW startup{};
            startup.StartupInfo.cb = sizeof(startup);
            startup.lpAttributeList = attrs;
            auto emptyEnvironment = profileEnvironment();
            if (emptyEnvironment.empty()) { std::fwprintf(stderr, L"LOCALAPPDATA unavailable\n"); }
            else
            if (checked(CreateProcessW(executable, command.data(), nullptr, nullptr, FALSE,
                EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT,
                emptyEnvironment.data(), nullptr, &startup.StartupInfo, &pi), L"CreateProcessW")) {
              DWORD waited = WaitForSingleObject(pi.hProcess, 10000);
              if (waited == WAIT_OBJECT_0) {
                DWORD exitCode = 0;
                if (checked(GetExitCodeProcess(pi.hProcess, &exitCode), L"GetExitCodeProcess")) result = static_cast<int>(exitCode);
              } else { DWORD error = waited == WAIT_FAILED ? GetLastError() : ERROR_SUCCESS; std::fwprintf(stderr, L"child wait: %lu error: %lu\n", waited, error); result = 5; }
              CloseHandle(pi.hThread);
              CloseHandle(pi.hProcess);
            }
          } else { DWORD error = GetLastError(); std::fwprintf(stderr, L"GetModuleFileName failed or truncated: %lu\n", error); }
        }
        DeleteProcThreadAttributeList(attrs);
      }
    }
    // Closing the job also terminates a timed-out child.
    CloseHandle(job);
  }
  if (result != 0) std::fwprintf(stderr, L"AppContainer probe failed (%d)\n", result);
  FreeSid(sid);
  HRESULT cleanup = DeleteAppContainerProfile(name.c_str());
  if (FAILED(cleanup)) { std::fwprintf(stderr, L"profile cleanup failed: 0x%08lx\n", static_cast<unsigned long>(cleanup)); return result ? result : 6; }
  return result;
}
