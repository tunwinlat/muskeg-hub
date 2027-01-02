#define WIN32_LEAN_AND_MEAN
#define _WIN32_WINNT 0x0A00
#include "../status-broker.h"
#include "../status-job.h"
#include "../status-journal-format.h"
#include "../installer-peer.h"
#include "../installer-rendezvous.h"
#include <bcrypt.h>
#include <cstdio>
#include <cstdlib>
#include <vector>
#include <thread>

namespace muskeg::windows {
struct StatusJournalFixture {
  static bool reserve(StatusJournal& journal, const StatusScopeIdentity& identity) {
    return journal.reserve(identity);
  }
  static bool settle(StatusJournal& journal, const StatusScopeIdentity& identity) {
    return journal.settleDrained(identity);
  }
};
}

namespace {
using namespace muskeg::windows;
const StatusScopeIdentity interrupted{Vendor::Muse, L"workspace", L"interrupted", std::wstring(32, L'a')};
const StatusScopeIdentity drained{Vendor::Antigravity, L"workspace", L"drained", std::wstring(32, L'b')};

struct Handle {
  HANDLE value = nullptr;
  explicit Handle(HANDLE handle = nullptr) : value(handle) {}
  ~Handle() { if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value); }
  Handle(const Handle&) = delete;
  Handle& operator=(const Handle&) = delete;
};

int fail(const char* stage) {
  std::fprintf(stderr, "%s failed, Win32 error %lu\n", stage, GetLastError());
  return 1;
}

std::wstring executable() {
  wchar_t path[MAX_PATH]{};
  const auto size = GetModuleFileNameW(nullptr, path, MAX_PATH);
  return size && size < MAX_PATH ? std::wstring(path, size) : std::wstring{};
}

bool worker(const std::wstring& arguments, HANDLE job, Handle& process, bool inherit = false) {
  const auto image = executable();
  if (image.empty()) return false;
  std::wstring command = L"\"" + image + L"\" " + arguments;
  STARTUPINFOEXW startup{};
  startup.StartupInfo.cb = job ? sizeof(startup) : sizeof(startup.StartupInfo);
  DWORD flags = CREATE_SUSPENDED | (job ? DETACHED_PROCESS : CREATE_NO_WINDOW);
  std::vector<unsigned char> storage;
  DWORD policy = PROCESS_CREATION_CHILD_PROCESS_RESTRICTED;
  if (job) {
    SIZE_T size = 0;
    InitializeProcThreadAttributeList(nullptr, 2, 0, &size);
    if (!size) return false;
    storage.resize(size);
    startup.lpAttributeList = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(storage.data());
    if (!InitializeProcThreadAttributeList(startup.lpAttributeList, 2, 0, &size)) return false;
    if (!UpdateProcThreadAttribute(startup.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST,
            &job, sizeof(job), nullptr, nullptr) ||
        !UpdateProcThreadAttribute(startup.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_CHILD_PROCESS_POLICY,
            &policy, sizeof(policy), nullptr, nullptr)) {
      DeleteProcThreadAttributeList(startup.lpAttributeList);
      return false;
    }
    flags |= EXTENDED_STARTUPINFO_PRESENT;
  }
  PROCESS_INFORMATION result{};
  const auto started = CreateProcessW(image.c_str(), command.data(), nullptr, nullptr, inherit,
      flags, nullptr, nullptr, &startup.StartupInfo, &result);
  if (job) DeleteProcThreadAttributeList(startup.lpAttributeList);
  if (!started) return false;
  process.value = result.hProcess;
  const Handle thread(result.hThread);
  if ((job && !AttestSingleStatusProcess(job, process.value)) || ResumeThread(thread.value) != 1) {
    TerminateProcess(process.value, 1);
    WaitForSingleObject(process.value, 5000);
    return false;
  }
  return true;
}

bool expectExit(HANDLE process, DWORD expected) {
  if (WaitForSingleObject(process, 10000) != WAIT_OBJECT_0) {
    TerminateProcess(process, 1);
    WaitForSingleObject(process, 5000);
    return false;
  }
  DWORD code = 0;
  return GetExitCodeProcess(process, &code) && code == expected;
}

std::unique_ptr<StatusJournal> open(const std::wstring& path) {
  return StatusJournal::Open(StatusRegistryAnchor::OpenFixture(path));
}

int exerciseWorker(const std::wstring& root, bool retire, HANDLE ready = nullptr, HANDLE mapping = nullptr) {
  auto journal = open(root);
  const auto& identity = retire ? drained : interrupted;
  if (!journal || !StatusJournalFixture::reserve(*journal, identity)) return fail("worker reservation");
  const Handle job(CreateJobObjectW(nullptr, nullptr));
  Handle process;
  if (!ConfigureOwnedJob(job.value, true) || !worker(L"--synthetic-provider", job.value, process))
    return fail("owned process launch");
  if (retire) {
    if (!TerminateJobObject(job.value, 7) ||
        !WaitForHeldJobDrain(job.value, process.value, GetTickCount64() + 5000) || !expectExit(process.value, 7) ||
        !StatusJournalFixture::settle(*journal, identity)) return fail("durable observed retirement");
    ExitProcess(73);  // No destructor, control reply, or cooperative cleanup.
  }
  auto* pid = static_cast<DWORD*>(MapViewOfFile(mapping, FILE_MAP_WRITE, 0, 0, sizeof(DWORD)));
  if (!pid) return fail("map provider identity");
  *pid = GetProcessId(process.value);
  UnmapViewOfFile(pid);
  if (!SetEvent(ready)) return fail("publish provider identity");
  Sleep(30000);
  return fail("interruption did not arrive");
}

const StatusControlBinding controlBinding{"fixture-peer", "antigravity", "staged-workspace", "staged-profile",
    "fixture-attachment", "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"};

std::vector<uint8_t> bytes(const std::string& value) {
  return {value.begin(), value.end()};
}

int controlHost(const wchar_t* nonce, DWORD brokerPid, bool exitEarly, HANDLE returned) {
  const Handle broker(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, brokerPid));
  const auto pipe = OpenStatusRendezvous(nonce, GetCurrentProcess(), broker.value, 5000, nullptr);
  if (pipe == INVALID_HANDLE_VALUE) return fail("authenticate broker pipe");
  if (exitEarly) {
    const Handle connected(pipe);
    Sleep(15000);
    return fail("host was not interrupted");
  }
  const auto result = ExchangeInstallerFrames(pipe, broker.value, nullptr, 5000, InstallerFrameOrder::SendThenReceive,
      bytes(statusControlFrame(controlBinding, "revoke")));
  return result.status == InstallerFrameStatus::Complete && result.received == bytes(statusControlFrame(controlBinding, "Drained")) &&
      WaitForSingleObject(returned, 5000) == WAIT_OBJECT_0
      ? 0 : fail("read retirement");
}

bool controlExchange(const std::shared_ptr<StatusJournal>& journal, bool loseHost) {
  unsigned char random[16]{};
  if (BCryptGenRandom(nullptr, random, sizeof(random), BCRYPT_USE_SYSTEM_PREFERRED_RNG) < 0) return false;
  std::wstring nonce;
  for (const auto byte : random) {
    nonce.push_back(L"0123456789abcdef"[byte >> 4]);
    nonce.push_back(L"0123456789abcdef"[byte & 15]);
  }
  InstallerRendezvous pending;
  struct ControlOperation {
    std::shared_ptr<StatusJournal> journal;
    Handle job{CreateJobObjectW(nullptr, nullptr)}, process;
    bool drain() const {
      return TerminateJobObject(job.value, 7) && WaitForHeldJobDrain(job.value, process.value, GetTickCount64() + 3000);
    }
  };
  const auto operation = std::make_shared<ControlOperation>();
  operation->journal = journal;
  Handle host;
  SECURITY_ATTRIBUTES inherit{sizeof(inherit), nullptr, TRUE};
  const Handle returned(CreateEventW(&inherit, TRUE, FALSE, nullptr));
  const auto& identity = loseHost ? interrupted : drained;
  if (!returned.value || !CreateStatusRendezvous(nonce.c_str(), GetCurrentProcess(), pending) ||
      !worker(L"--control-host " + nonce + L" " + std::to_wstring(GetCurrentProcessId()) +
          (loseHost ? L" lose " : L" drain ") + std::to_wstring(reinterpret_cast<UINT_PTR>(returned.value)),
          nullptr, host, true)) return false;
  auto accepted = AcceptStatusRendezvous(pending, GetCurrentProcess(), host.value, 5000, nullptr);
  if (!accepted) {
    TerminateProcess(host.value, 1);
    expectExit(host.value, 1);
    return false;
  }
  const auto pipe = accepted->takeFixturePipe();
  if (VerifyInstallerPipeClient(pipe, GetCurrentProcess()) || !StatusJournalFixture::reserve(*journal, identity) ||
      !ConfigureOwnedJob(operation->job.value, true) ||
      !worker(L"--synthetic-provider", operation->job.value, operation->process)) {
    CloseHandle(pipe);
    TerminateProcess(host.value, 1);
    expectExit(host.value, 1);
    return false;
  }
  std::thread interrupt;
  if (loseHost) interrupt = std::thread([handle = host.value] { Sleep(200); TerminateProcess(handle, 79); });
  const auto state = RespondLocalFrame(pipe, host.value, nullptr, 5000, {
    4096,
    [operation, loseHost, identity](const std::vector<uint8_t>& request) -> std::vector<uint8_t> {
      if (loseHost || !statusControlMatches(controlBinding, std::string(request.begin(), request.end())) ||
          !operation->drain() || !StatusJournalFixture::settle(*operation->journal, identity)) return {};
      return bytes(statusControlFrame(controlBinding, "Drained"));
    },
    [operation, loseHost] { if (loseHost) operation->drain(); },
  });
  SetEvent(returned.value);
  if (interrupt.joinable()) interrupt.join();
  // On peer loss the caller can return before the control worker joins the
  // cancelled read. Observe the held job/leader instead of an early result.
  if (loseHost) {
    return state == InstallerFrameStatus::PeerGone && expectExit(host.value, 79) &&
        expectExit(operation->process.value, 7);
  }
  return state == InstallerFrameStatus::Complete && expectExit(host.value, 0);
}

int driver(const std::wstring& root) {
  const auto rootArg = L" \"" + root + L"\"";
  if (open(root)) return fail("unprovisioned open");
  {
    auto anchor = StatusRegistryAnchor::OpenFixture(root, true);
    if (!anchor || !anchor->initializeJournal() || anchor->initializeJournal()) return fail("fresh provisioning");
    Handle contender;
    if (!worker(L"--contender" + rootArg, nullptr, contender) || !expectExit(contender.value, 0))
      return fail("cross-process ownership");
  }
  if (StatusRegistryAnchor::OpenFixture(root, true)) return fail("reprovisioned anchor");

  SECURITY_ATTRIBUTES inherit{sizeof(inherit), nullptr, TRUE};
  const Handle ready(CreateEventW(&inherit, TRUE, FALSE, nullptr));
  const Handle mapping(CreateFileMappingW(INVALID_HANDLE_VALUE, &inherit, PAGE_READWRITE, 0, sizeof(DWORD), nullptr));
  const auto handleArg = [](HANDLE value) { return L" " + std::to_wstring(reinterpret_cast<UINT_PTR>(value)); };
  Handle owner;
  if (!ready.value || !mapping.value ||
      !worker(L"--interrupted-owner" + rootArg + handleArg(ready.value) + handleArg(mapping.value), nullptr, owner, true))
    return fail("interrupted owner startup");
  HANDLE waits[] = {ready.value, owner.value};
  if (WaitForMultipleObjects(2, waits, FALSE, 10000) != WAIT_OBJECT_0) {
    TerminateProcess(owner.value, 1);
    expectExit(owner.value, 1);
    return fail("provider ready");
  }
  const auto* pid = static_cast<const DWORD*>(MapViewOfFile(mapping.value, FILE_MAP_READ, 0, 0, sizeof(DWORD)));
  const Handle provider(pid ? OpenProcess(SYNCHRONIZE, FALSE, *pid) : nullptr);
  if (pid) UnmapViewOfFile(pid);
  const bool live = provider.value && WaitForSingleObject(provider.value, 0) == WAIT_TIMEOUT;
  if (!TerminateProcess(owner.value, 79) || !expectExit(owner.value, 79)) return fail("interrupt owner");
  if (!live || WaitForSingleObject(provider.value, 5000) != WAIT_OBJECT_0) return fail("kill on owner exit");
  {
    auto journal = open(root);
    auto replacement = interrupted;
    replacement.launchId.assign(32, L'c');
    if (!journal || journal->recovered().size() != 1 ||
        journal->recovered()[0].identity.launchId != interrupted.launchId ||
        StatusJournalFixture::reserve(*journal, replacement)) return fail("recovered interrupted hold");
  }
  Handle retirement;
  if (!worker(L"--retire" + rootArg, nullptr, retirement) || !expectExit(retirement.value, 73))
    return fail("retirement worker");
  {
    auto journal = open(root);
    auto replacement = drained;
    replacement.launchId.assign(32, L'd');
    if (!journal || journal->recovered().size() != 1 ||
        StatusJournalFixture::reserve(*journal, drained) ||
        !StatusJournalFixture::reserve(*journal, replacement)) return fail("recovered committed retirement");
  }
  Handle torn;
  if (!worker(L"--torn-write" + rootArg, nullptr, torn) || !expectExit(torn.value, 74) || open(root))
    return fail("torn journal refusal");

  const auto controlRoot = root + L"\\control";
  if (!CreateDirectoryW(controlRoot.c_str(), nullptr)) return fail("disposable control root");
  {
    auto anchor = StatusRegistryAnchor::OpenFixture(controlRoot, true);
    if (!anchor || !anchor->initializeJournal()) return fail("control journal");
  }
  {
    std::shared_ptr<StatusJournal> journal = open(controlRoot);
    if (!journal || !controlExchange(journal, false) || !controlExchange(journal, true))
      return fail("authenticated control and host loss");
  }
  auto reopened = open(controlRoot);
  const auto deadline = GetTickCount64() + 5000;
  while (!reopened && GetTickCount64() < deadline) {
    Sleep(10);
    reopened = open(controlRoot);
  }
  if (!reopened || reopened->recovered().size() != 1 ||
      reopened->recovered()[0].identity.launchId != interrupted.launchId)
    return fail("journal after authenticated host loss");
  std::puts("Passed interrupted job ownership, restart, replay, torn-tail refusal, and authenticated control retirement and host loss.");
  return 0;
}
}

int wmain(int argc, wchar_t** argv) {
  if (argc == 2 && std::wstring_view(argv[1]) == L"--synthetic-provider") {
    Sleep(30000);
    return 1;
  }
  if (argc < 3) return 2;
  const std::wstring_view mode(argv[1]);
  const std::wstring root(argv[2]);
  if (argc == 6 && mode == L"--control-host")
    return controlHost(argv[2], wcstoul(argv[3], nullptr, 10), std::wstring_view(argv[4]) == L"lose",
        reinterpret_cast<HANDLE>(_wcstoui64(argv[5], nullptr, 10)));
  if (argc == 3 && mode == L"--disposable-root") return driver(root);
  if (argc == 3 && mode == L"--contender") return StatusRegistryAnchor::OpenFixture(root) ? 1 : 0;
  if (argc == 3 && mode == L"--retire") return exerciseWorker(root, true);
  if (argc == 5 && mode == L"--interrupted-owner")
    return exerciseWorker(root, false, reinterpret_cast<HANDLE>(_wcstoui64(argv[3], nullptr, 10)),
        reinterpret_cast<HANDLE>(_wcstoui64(argv[4], nullptr, 10)));
  if (argc == 3 && mode == L"--torn-write") {
    auto anchor = StatusRegistryAnchor::OpenFixture(root);
    std::string bytes;
    if (!anchor || !anchor->openJournal(bytes) || !anchor->appendJournal(bytes.size(), "3 reserve muse"))
      return fail("simulate incomplete publication");
    ExitProcess(74);
  }
  return 2;
}
