// Test-only Windows containment fixture. No vendor process is admitted.
#define _WIN32_WINNT 0x0A00
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <userenv.h>
#include <shlobj.h>
#include <knownfolders.h>
#include <cstdio>
#include <string>
#include <vector>

struct Handle {
  HANDLE h = nullptr;
  explicit Handle(HANDLE value = nullptr) : h(value) {}
  ~Handle() { if (h && h != INVALID_HANDLE_VALUE) CloseHandle(h); }
  Handle(const Handle&) = delete;
  Handle& operator=(const Handle&) = delete;
};
static std::wstring self() {
  wchar_t p[32768]; DWORD n = GetModuleFileNameW(nullptr, p, 32768);
  return n && n < 32768 ? std::wstring(p, n) : L"";
}
static bool token_ok(HANDLE process, PSID sid) {
  HANDLE raw = nullptr;
  if (!OpenProcessToken(process, TOKEN_QUERY, &raw)) return false;
  Handle token(raw); DWORD n = 0;
  GetTokenInformation(token.h, TokenAppContainerSid, nullptr, 0, &n);
  if (!n) return false;
  std::vector<BYTE> buf(n);
  if (!GetTokenInformation(token.h, TokenAppContainerSid, buf.data(), n, &n)) return false;
  auto actual = reinterpret_cast<TOKEN_APPCONTAINER_INFORMATION*>(buf.data())->TokenAppContainer;
  if (!actual || !EqualSid(actual, sid)) return false;
  n = 0; GetTokenInformation(token.h, TokenCapabilities, nullptr, 0, &n);
  if (!n) return false;
  buf.resize(n);
  return GetTokenInformation(token.h, TokenCapabilities, buf.data(), n, &n) &&
    reinterpret_cast<TOKEN_GROUPS*>(buf.data())->GroupCount == 0;
}
static bool member(HANDLE process, HANDLE job, PSID sid) {
  BOOL in = FALSE; wchar_t image[32768]; DWORD length = 32768;
  if (!QueryFullProcessImageNameW(process, 0, image, &length) || _wcsicmp(image, self().c_str()) != 0) return false;
  return WaitForSingleObject(process, 0) == WAIT_TIMEOUT &&
    IsProcessInJob(process, job, &in) && in && token_ok(process, sid);
}
static bool fixture_allowed() {
  BOOL inJob = FALSE;
  if (!IsProcessInJob(GetCurrentProcess(), nullptr, &inJob) || !inJob) return false;
  HANDLE raw = nullptr;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &raw)) return false;
  Handle token(raw); DWORD n = 0;
  GetTokenInformation(token.h, TokenAppContainerSid, nullptr, 0, &n);
  if (!n) return false;
  std::vector<BYTE> bytes(n);
  if (!GetTokenInformation(token.h, TokenAppContainerSid, bytes.data(), n, &n)) return false;
  PSID sid = reinterpret_cast<TOKEN_APPCONTAINER_INFORMATION*>(bytes.data())->TokenAppContainer;
  return sid && token_ok(GetCurrentProcess(), sid);
}
static std::wstring system_directory() {
  wchar_t path[32768]; UINT n = GetSystemDirectoryW(path, 32768);
  return n && n < 32768 ? std::wstring(path, n) : L"";
}
static bool fixture_environment(std::vector<wchar_t>& env) {
  HANDLE raw = nullptr;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY | TOKEN_DUPLICATE | TOKEN_IMPERSONATE, &raw)) {
    std::fprintf(stderr, "broker: open token for known folder failed (%lu)\n", GetLastError()); return false;
  }
  Handle token(raw); PWSTR folder = nullptr;
  HRESULT hr = SHGetKnownFolderPath(FOLDERID_LocalAppData, KF_FLAG_DEFAULT, token.h, &folder);
  if (FAILED(hr) || !folder || !*folder) {
    std::fprintf(stderr, "broker: local app data lookup failed (0x%08lx)\n", static_cast<unsigned long>(hr));
    if (folder) CoTaskMemFree(folder);
    return false;
  }
  std::wstring entry = L"LOCALAPPDATA="; entry += folder; CoTaskMemFree(folder);
  env.assign(entry.begin(), entry.end()); env.push_back(0); env.push_back(0);
  return true;
}
static bool acceptable_caller() {
  DWORD session = 0;
  if (!ProcessIdToSessionId(GetCurrentProcessId(), &session) || !session) return false;
  HANDLE raw = nullptr;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &raw)) return false;
  Handle token(raw); TOKEN_ELEVATION elevation{}; DWORD n = 0;
  return GetTokenInformation(token.h, TokenElevation, &elevation, sizeof(elevation), &n) && !elevation.TokenIsElevated;
}
static bool write_line(HANDLE h, const std::string& line) {
  DWORD written = 0;
  return WriteFile(h, line.data(), static_cast<DWORD>(line.size()), &written, nullptr) && written == line.size();
}
static int leader() {
  auto exe = self(); auto cwd = system_directory(); auto cmd = L"\"" + exe + L"\" --fixture-leaf";
  STARTUPINFOW si{}; si.cb = sizeof(si); PROCESS_INFORMATION pi{};
  if (exe.empty() || cwd.empty() || !CreateProcessW(exe.c_str(), cmd.data(), nullptr, nullptr, FALSE,
      CREATE_NO_WINDOW, nullptr, cwd.c_str(), &si, &pi)) return 2;
  Handle process(pi.hProcess), thread(pi.hThread);
  if (!write_line(GetStdHandle(STD_OUTPUT_HANDLE), std::to_string(pi.dwProcessId) + "\n")) return 3;
  Sleep(60000); return 4;
}
static bool job_count(HANDLE job, DWORD& count) {
  JOBOBJECT_BASIC_ACCOUNTING_INFORMATION info{};
  if (!QueryInformationJobObject(job, JobObjectBasicAccountingInformation, &info, sizeof(info), nullptr)) return false;
  count = info.ActiveProcesses; return true;
}
static bool drain_job(HANDLE job, ULONGLONG end) {
  do {
    DWORD count = 0;
    if (!job_count(job, count)) { std::fprintf(stderr, "broker: job query failed\n"); return false; }
    if (!count) return GetTickCount64() <= end;
    Sleep(10);
  } while (GetTickCount64() < end);
  std::fprintf(stderr, "broker: job drain timed out\n"); return false;
}
static bool wait_exit(HANDLE process, ULONGLONG end) {
  ULONGLONG now = GetTickCount64();
  DWORD remaining = now < end ? static_cast<DWORD>(end - now) : 0;
  if (WaitForSingleObject(process, remaining) == WAIT_OBJECT_0 && GetTickCount64() <= end) return true;
  std::fprintf(stderr, "broker: verified process exit wait failed\n"); return false;
}
static int broker() {
  if (!acceptable_caller()) { std::fprintf(stderr, "broker: caller refused\n"); return 10; }
  if (GetFileType(GetStdHandle(STD_INPUT_HANDLE)) != FILE_TYPE_PIPE ||
      GetFileType(GetStdHandle(STD_OUTPUT_HANDLE)) != FILE_TYPE_PIPE) {
    std::fprintf(stderr, "broker: control pipes required\n"); return 16;
  }
  auto exe = self(); auto cwd = system_directory();
  if (exe.empty() || cwd.empty()) { std::fprintf(stderr, "broker: paths unavailable\n"); return 11; }
  std::vector<wchar_t> env;
  if (!fixture_environment(env)) return 17;
  auto name = L"Muskeg.SyntheticBroker." + std::to_wstring(GetCurrentProcessId()) + L"." + std::to_wstring(GetTickCount64());
  PSID sid = nullptr;
  if (FAILED(CreateAppContainerProfile(name.c_str(), name.c_str(), L"Synthetic broker fixture", nullptr, 0, &sid))) { std::fprintf(stderr, "broker: profile creation failed\n"); return 12; }
  int result = 13; const char* stage = "job or pipe setup";
  {
    Handle job(CreateJobObjectW(nullptr, nullptr));
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    SECURITY_ATTRIBUTES sa{}; sa.nLength = sizeof(sa); sa.bInheritHandle = TRUE;
    HANDLE readRaw = nullptr, writeRaw = nullptr;
    if (job.h && SetInformationJobObject(job.h, JobObjectExtendedLimitInformation, &limits, sizeof(limits)) &&
        CreatePipe(&readRaw, &writeRaw, &sa, 0)) {
      Handle readPipe(readRaw), writePipe(writeRaw);
      Handle nullIn(CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, &sa, OPEN_EXISTING, 0, nullptr));
      Handle nullErr(CreateFileW(L"NUL", GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, &sa, OPEN_EXISTING, 0, nullptr));
      if (SetHandleInformation(readPipe.h, HANDLE_FLAG_INHERIT, 0) && nullIn.h != INVALID_HANDLE_VALUE && nullErr.h != INVALID_HANDLE_VALUE) {
        stage = "attribute initialization";
        SIZE_T size = 0; InitializeProcThreadAttributeList(nullptr, 3, 0, &size);
        std::vector<BYTE> storage(size);
        auto attrs = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(storage.data());
        bool initialized = size && InitializeProcThreadAttributeList(attrs, 3, 0, &size);
        if (!initialized) std::fprintf(stderr, "broker: attribute list initialization failed (%lu)\n", GetLastError());
        if (initialized) {
          HANDLE jobs[] = {job.h}; HANDLE inherited[] = {nullIn.h, writePipe.h, nullErr.h};
          SECURITY_CAPABILITIES caps{}; caps.AppContainerSid = sid;
          bool configured = UpdateProcThreadAttribute(attrs, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST, jobs, sizeof(jobs), nullptr, nullptr) != FALSE;
          if (!configured) std::fprintf(stderr, "broker: job attribute failed (%lu)\n", GetLastError());
          if (configured && !UpdateProcThreadAttribute(attrs, 0, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, &caps, sizeof(caps), nullptr, nullptr)) {
            std::fprintf(stderr, "broker: security attribute failed (%lu)\n", GetLastError()); configured = false;
          }
          if (configured && !UpdateProcThreadAttribute(attrs, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, inherited, sizeof(inherited), nullptr, nullptr)) {
            std::fprintf(stderr, "broker: handle attribute failed (%lu)\n", GetLastError()); configured = false;
          }
          STARTUPINFOEXW si{}; si.StartupInfo.cb = sizeof(si); si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
          si.StartupInfo.hStdInput = nullIn.h; si.StartupInfo.hStdOutput = writePipe.h; si.StartupInfo.hStdError = nullErr.h; si.lpAttributeList = attrs;
          auto cmd = L"\"" + exe + L"\" --fixture-leader";
          PROCESS_INFORMATION pi{};
          stage = configured ? "fixture creation" : "attribute configuration";
          BOOL created = configured && CreateProcessW(exe.c_str(), cmd.data(), nullptr, nullptr, TRUE,
            EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW,
            env.data(), cwd.c_str(), &si.StartupInfo, &pi);
          if (configured && !created) std::fprintf(stderr, "broker: CreateProcessW failed (%lu)\n", GetLastError());
          DeleteProcThreadAttributeList(attrs);
          if (created) {
            Handle process(pi.hProcess), thread(pi.hThread);
            stage = "leader verification or resume";
            bool admitted = member(process.h, job.h, sid);
            if (admitted) admitted = ResumeThread(thread.h) == 1;
            if (!admitted) {
              if (!TerminateProcess(process.h, 1)) std::fprintf(stderr, "broker: leader termination failed\n");
              if (WaitForSingleObject(process.h, 10000) != WAIT_OBJECT_0) std::fprintf(stderr, "broker: leader exit wait failed\n");
            }
            if (admitted) {
              stage = "descendant startup or verification";
              // Bound the fixture startup wait, including a child that never writes.
              std::string line; bool complete = false; ULONGLONG deadline = GetTickCount64() + 10000;
              while (GetTickCount64() < deadline && line.size() < 16) {
                DWORD available = 0;
                if (!PeekNamedPipe(readPipe.h, nullptr, 0, nullptr, &available, nullptr)) break;
                if (!available) { if (WaitForSingleObject(process.h, 0) != WAIT_TIMEOUT) break; Sleep(10); continue; }
                char c = 0; DWORD got = 0;
                if (!ReadFile(readPipe.h, &c, 1, &got, nullptr) || got != 1) break;
                if (c == '\n') { complete = true; break; }
                if (c < '0' || c > '9') { line.clear(); break; }
                line += c;
              }
              unsigned long id = 0;
              if (complete && !line.empty()) { try { id = std::stoul(line); } catch (...) { id = 0; } }
              Handle descendant(id ? OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, id) : nullptr);
              if (descendant.h && id != pi.dwProcessId && member(process.h, job.h, sid) && member(descendant.h, job.h, sid) &&
                  write_line(GetStdHandle(STD_OUTPUT_HANDLE), "READY " + std::to_string(pi.dwProcessId) + " " + std::to_string(id) + "\n")) {
                stage = "control or cancellation";
                std::string request; bool commandComplete = false;
                ULONGLONG controlDeadline = GetTickCount64() + 45000;
                while (request.size() <= 16 && GetTickCount64() < controlDeadline) {
                  DWORD available = 0;
                  if (!PeekNamedPipe(GetStdHandle(STD_INPUT_HANDLE), nullptr, 0, nullptr, &available, nullptr)) break;
                  if (!available) { Sleep(10); continue; }
                  char c = 0; DWORD got = 0;
                  if (!ReadFile(GetStdHandle(STD_INPUT_HANDLE), &c, 1, &got, nullptr) || got != 1) break;
                  if (c == '\n') { commandComplete = true; break; }
                  request += c;
                }
                if (commandComplete && request == "CANCEL") {
                  ULONGLONG end = GetTickCount64() + 10000;
                  if (TerminateJobObject(job.h, 1) && drain_job(job.h, end) &&
                      wait_exit(process.h, end) && wait_exit(descendant.h, end) &&
                      write_line(GetStdHandle(STD_OUTPUT_HANDLE), "CANCELLED\n")) result = 0;
                }
              }
            }
          }
        }
      }
    }
    if (job.h && result != 0) {
      if (!TerminateJobObject(job.h, 1)) std::fprintf(stderr, "broker: job termination failed\n");
      if (!drain_job(job.h, GetTickCount64() + 10000)) std::fprintf(stderr, "broker: failure cleanup incomplete\n");
    }
  } // Closing the only job handle kills the process tree on all failure paths.
  FreeSid(sid);
  if (FAILED(DeleteAppContainerProfile(name.c_str()))) {
    std::fprintf(stderr, "broker: profile cleanup failed\n");
    if (result == 0) result = 14;
  }
  if (result) std::fprintf(stderr, "broker: %s failed (result %d)\n", stage, result);
  return result;
}
int wmain(int argc, wchar_t** argv) {
  if (argc == 2 && (std::wstring(argv[1]) == L"--fixture-leaf" || std::wstring(argv[1]) == L"--fixture-leader")) {
    if (!fixture_allowed()) { std::fprintf(stderr, "broker: fixture context refused\n"); return 15; }
    if (std::wstring(argv[1]) == L"--fixture-leaf") { Sleep(60000); return 1; }
    return leader();
  }
  if (argc != 1) return 2;
  return broker();
}
