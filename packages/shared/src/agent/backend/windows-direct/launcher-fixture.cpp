#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <array>
#include <charconv>
#include <cstdio>
#include <cwchar>
#include <string>
#include <string_view>
#include <vector>

namespace {
constexpr DWORD kTimeout = 10000;
struct Handle {
  HANDLE value = nullptr;
  explicit Handle(HANDLE raw = nullptr) : value(raw) {}
  ~Handle() { close(); }
  Handle(const Handle&) = delete;
  Handle& operator=(const Handle&) = delete;
  void close() { if (value) CloseHandle(value); value = nullptr; }
};
struct Child { Handle process, thread; };

bool waitExit(HANDLE process, DWORD expected) {
  DWORD code = 0;
  return WaitForSingleObject(process, kTimeout) == WAIT_OBJECT_0 &&
      GetExitCodeProcess(process, &code) && code == expected;
}
int fail(const char* step) {
  std::fprintf(stderr, "%s (%lu)\n", step, GetLastError());
  return 1;
}

std::wstring self() {
  wchar_t path[MAX_PATH]{};
  const auto size = GetModuleFileNameW(nullptr, path, MAX_PATH);
  return size && size < MAX_PATH ? std::wstring(path, size) : std::wstring{};
}

bool start(const std::wstring& image, const std::wstring& args, Child& child,
    const std::array<HANDLE, 3>* pipes = nullptr, HANDLE token = nullptr) {
  STARTUPINFOEXW startup{};
  startup.StartupInfo.cb = pipes ? sizeof(startup) : sizeof(startup.StartupInfo);
  std::vector<BYTE> storage;
  auto inherited = pipes ? *pipes : std::array<HANDLE, 3>{};
  if (pipes) {
    SIZE_T size = 0;
    InitializeProcThreadAttributeList(nullptr, 1, 0, &size);
    if (!size) return false;
    storage.resize(size);
    startup.lpAttributeList = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(storage.data());
    if (!InitializeProcThreadAttributeList(startup.lpAttributeList, 1, 0, &size)) return false;
    if (!UpdateProcThreadAttribute(startup.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
        inherited.data(), sizeof(inherited), nullptr, nullptr)) {
      DeleteProcThreadAttributeList(startup.lpAttributeList);
      return false;
    }
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    startup.StartupInfo.hStdInput = inherited[0];
    startup.StartupInfo.hStdOutput = inherited[1];
    startup.StartupInfo.hStdError = inherited[2];
  }
  auto command = L"\"" + image + L"\" " + args;
  PROCESS_INFORMATION result{};
  const DWORD flags = CREATE_NO_WINDOW | (pipes ? EXTENDED_STARTUPINFO_PRESENT : 0);
  const auto ok = token
      ? CreateProcessAsUserW(token, image.c_str(), command.data(), nullptr, nullptr, pipes != nullptr, flags,
          nullptr, nullptr, &startup.StartupInfo, &result)
      : CreateProcessW(image.c_str(), command.data(), nullptr, nullptr, pipes != nullptr, flags,
          nullptr, nullptr, &startup.StartupInfo, &result);
  if (pipes) DeleteProcThreadAttributeList(startup.lpAttributeList);
  if (!ok) return false;
  child.process.value = result.hProcess;
  child.thread.value = result.hThread;
  return true;
}

bool makePipe(Handle& read, Handle& write, bool parentReads) {
  SECURITY_ATTRIBUTES inherit{sizeof(inherit), nullptr, TRUE};
  return CreatePipe(&read.value, &write.value, &inherit, 4096) &&
      SetHandleInformation(parentReads ? read.value : write.value, HANDLE_FLAG_INHERIT, 0);
}
bool writeAll(HANDLE pipe, std::string_view text) {
  DWORD n = 0;
  return WriteFile(pipe, text.data(), static_cast<DWORD>(text.size()), &n, nullptr) && n == text.size();
}

std::string line(HANDLE pipe) {
  const auto deadline = GetTickCount64() + kTimeout;
  std::string result;
  while (GetTickCount64() < deadline && result.size() < 256) {
    DWORD available = 0, read = 0;
    char byte = 0;
    if (!PeekNamedPipe(pipe, nullptr, 0, nullptr, &available, nullptr)) return {};
    if (!available) { Sleep(5); continue; }
    if (!ReadFile(pipe, &byte, 1, &read, nullptr) || read != 1) return {};
    if (byte == '\n') return result;
    result.push_back(byte);
  }
  return {};
}

std::wstring launchArgs(const wchar_t* digest, const wchar_t* verb) {
  return L"--run " + std::to_wstring(GetCurrentProcessId()) + L" antigravity " + digest +
      L" \"" + self() + L"\" " + verb;
}

struct Scenario {
  Child wrapper;
  Handle input, output, error;

  bool launch(const wchar_t* launcher, const wchar_t* digest, const wchar_t* command = L"acp") {
    Handle childIn, childOut, childError;
    if (!makePipe(childIn, input, false) || !makePipe(output, childOut, true) ||
        !makePipe(error, childError, true)) return false;
    const std::array<HANDLE, 3> stdio{childIn.value, childOut.value, childError.value};
    return start(launcher, launchArgs(digest, command), wrapper, &stdio);
  }
  bool identities(const std::string& text, Handle& process, Handle& descendant) {
    DWORD leaderPid = 0, descendantPid = 0;
    const auto separator = text.find(' ');
    if (separator == std::string::npos) return false;
    const auto middle = text.data() + separator;
    const auto ending = text.data() + text.size();
    if (std::from_chars(text.data(), middle, leaderPid).ptr != middle ||
        std::from_chars(middle + 1, ending, descendantPid).ptr != ending ||
        !leaderPid || !descendantPid) return false;
    process.value = OpenProcess(SYNCHRONIZE, FALSE, leaderPid);
    descendant.value = OpenProcess(SYNCHRONIZE, FALSE, descendantPid);
    return process.value && descendant.value && WaitForSingleObject(process.value, 0) == WAIT_TIMEOUT &&
        WaitForSingleObject(descendant.value, 0) == WAIT_TIMEOUT;
  }
};

int provider() {
  Child descendant;
  if (!start(self(), L"--descendant", descendant)) return fail("start owned descendant");
  const auto ids = std::to_string(GetCurrentProcessId()) + " " + std::to_string(GetProcessId(descendant.process.value)) + "\n";
  if (!writeAll(GetStdHandle(STD_OUTPUT_HANDLE), ids) || !writeAll(GetStdHandle(STD_ERROR_HANDLE), "diagnostic\n"))
    return fail("provider pipes");
  char request = 0;
  DWORD count = 0;
  return ReadFile(GetStdHandle(STD_INPUT_HANDLE), &request, 1, &count, nullptr) && count == 1 && request == 'x' ? 0 : 2;
}

int disappearingHost(const wchar_t* launcher, const wchar_t* digest) {
  Scenario scenario;
  if (!scenario.launch(launcher, digest)) return fail("launch for host loss");
  const auto identities = line(scenario.output.value);
  if (identities.empty() || !writeAll(GetStdHandle(STD_OUTPUT_HANDLE), identities + "\n"))
    return fail("publish live process identities");
  // No cooperative stop. The runtime wrapper must observe host loss.
  Sleep(kTimeout);
  return 1;
}

int medium(const wchar_t* launcher, const wchar_t* digest) {
  Handle actualToken;
  TOKEN_ELEVATION actualElevation{};
  DWORD bytes = 0, session = 0;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &actualToken.value)) return 21;
  if (!GetTokenInformation(actualToken.value, TokenElevation, &actualElevation, sizeof(actualElevation), &bytes) ||
      actualElevation.TokenIsElevated) return 22;
  if (!GetTokenInformation(actualToken.value, TokenSessionId, &session, sizeof(session), &bytes) || !session) return 23;
  Child probe;
  if (!start(launcher, L"--probe", probe) || !waitExit(probe.process.value, 0)) return 24;
  const std::wstring badDigest(64, L'0');
  Scenario refused, verb;
  if (!refused.launch(launcher, badDigest.c_str()) || !waitExit(refused.wrapper.process.value, 125) ||
      !verb.launch(launcher, digest, L"auth") || !waitExit(verb.wrapper.process.value, 125))
    return 25;
  Scenario regular;
  Handle leader, descendant;
  if (!regular.launch(launcher, digest) ||
      !regular.identities(line(regular.output.value), leader, descendant) || line(regular.error.value) != "diagnostic" ||
      !writeAll(regular.input.value, "x") || !waitExit(regular.wrapper.process.value, 0) ||
      WaitForSingleObject(leader.value, kTimeout) != WAIT_OBJECT_0 ||
      WaitForSingleObject(descendant.value, kTimeout) != WAIT_OBJECT_0) return 26;
  Scenario forced;
  Handle forcedLeader, forcedDescendant;
  if (!forced.launch(launcher, digest) ||
      !forced.identities(line(forced.output.value), forcedLeader, forcedDescendant) ||
      !TerminateProcess(forced.wrapper.process.value, 79) ||
      !waitExit(forced.wrapper.process.value, 79) ||
      WaitForSingleObject(forcedLeader.value, kTimeout) != WAIT_OBJECT_0 ||
      WaitForSingleObject(forcedDescendant.value, kTimeout) != WAIT_OBJECT_0) return 27;

  Handle hostInput, heldInput, hostOutput, heldOutput, hostError, heldError;
  Child host;
  if (!makePipe(hostInput, heldInput, false) || !makePipe(heldOutput, hostOutput, true) ||
      !makePipe(heldError, hostError, true)) return fail("create host observation pipes");
  const std::array<HANDLE, 3> stdio{hostInput.value, hostOutput.value, hostError.value};
  if (!start(self(), L"--host \"" + std::wstring(launcher) + L"\" " + digest, host, &stdio))
    return fail("start separate embedded host");
  hostOutput.close();
  Handle abandonedLeader, abandonedDescendant;
  if (!regular.identities(line(heldOutput.value), abandonedLeader, abandonedDescendant) ||
      !TerminateProcess(host.process.value, 77) || !waitExit(host.process.value, 77) ||
      WaitForSingleObject(abandonedLeader.value, kTimeout) != WAIT_OBJECT_0 ||
      WaitForSingleObject(abandonedDescendant.value, kTimeout) != WAIT_OBJECT_0) return fail("host loss and job drain");
  return 0;
}
}  // namespace

int wmain(int argc, wchar_t** argv) {
  if (argc == 2 && std::wstring_view(argv[1]) == L"acp") return provider();
  if (argc == 2 && std::wstring_view(argv[1]) == L"--descendant") { Sleep(60000); return 1; }
  if (argc == 4 && std::wstring_view(argv[1]) == L"--host") return disappearingHost(argv[2], argv[3]);
  if (argc == 4 && std::wstring_view(argv[1]) == L"--medium") return medium(argv[2], argv[3]);
  if (argc != 3) return 2;
  Handle current;
  TOKEN_ELEVATION elevation{};
  DWORD size = 0;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY | TOKEN_DUPLICATE | TOKEN_ADJUST_DEFAULT |
      TOKEN_ASSIGN_PRIMARY, &current.value) ||
      !GetTokenInformation(current.value, TokenElevation, &elevation, sizeof(elevation), &size)) return fail("inspect test token");
  if (!elevation.TokenIsElevated) {
    const auto result = medium(argv[1], argv[2]);
    if (!result) std::puts("Medium interactive token, exact pins, job-owned descendants and host loss passed.");
    return result;
  }
  Child elevated;
  if (!start(argv[1], L"--probe", elevated) || !waitExit(elevated.process.value, 125)) return fail("elevated token refused");
  // Derive a disposable lower-integrity token from this runner's existing user.
  Handle limited;
  if (!CreateRestrictedToken(current.value, LUA_TOKEN, 0, nullptr, 0, nullptr, 0, nullptr, &limited.value))
    return fail("derive non-elevated runner token");
  alignas(DWORD) BYTE sid[SECURITY_MAX_SID_SIZE]{};
  DWORD sidSize = sizeof(sid);
  if (!CreateWellKnownSid(WinMediumLabelSid, nullptr, sid, &sidSize)) return fail("medium SID");
  TOKEN_MANDATORY_LABEL label{{sid, SE_GROUP_INTEGRITY}};
  if (!SetTokenInformation(limited.value, TokenIntegrityLevel, &label, static_cast<DWORD>(sizeof(label)) + sidSize))
    return fail("set medium integrity");
  Child worker;
  Handle input, parentInput, output, parentOutput, error, parentError;
  if (!makePipe(input, parentInput, false) || !makePipe(parentOutput, output, true) ||
      !makePipe(parentError, error, true)) return fail("open diagnostic pipes");
  const std::array<HANDLE, 3> stdio{input.value, output.value, error.value};
  if (!start(self(), L"--medium \"" + std::wstring(argv[1]) + L"\" " + argv[2], worker, &stdio, limited.value))
    return fail("start runner under non-elevated token");
  input.close(); output.close(); error.close();
  if (!waitExit(worker.process.value, 0)) {
    DWORD exit = 0;
    GetExitCodeProcess(worker.process.value, &exit);
    std::fprintf(stderr, "Non-elevated worker exit %lu (21 token, 22 elevation, 23 session, 24 probe, 25 denial, 26 stdio, 27 stop).\n", exit);
    const auto diagnostic = line(parentError.value);
    if (!diagnostic.empty()) std::fprintf(stderr, "%s\n", diagnostic.c_str());
    if (WaitForSingleObject(worker.process.value, 0) == WAIT_TIMEOUT) TerminateProcess(worker.process.value, 1);
    return fail("non-elevated fixture");
  }
  std::puts("Elevated refusal and non-elevated stdio, exact pins, owned descendants and host loss passed.");
  return 0;
}
