#define WIN32_LEAN_AND_MEAN
#define _WIN32_WINNT 0x0A00
#include "../installer-framing.h"
#include "../status-forwarding.h"
#include "../status-job.h"
#include "../status-host-connection.h"
#include <bcrypt.h>
#include <array>
#include <cstdio>
#include <cstdlib>
#include <string_view>
#include <thread>

#pragma comment(lib, "bcrypt.lib")

namespace {
using namespace muskeg::windows;
constexpr DWORD kTimeout = 8000;
struct Handle {
  HANDLE value = nullptr;
  explicit Handle(HANDLE handle = nullptr) : value(handle) {}
  ~Handle() { close(); }
  void close() {
    if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value);
    value = nullptr;
  }
  Handle(const Handle&) = delete;
  Handle& operator=(const Handle&) = delete;
};

int fail(const char* step) {
  std::fprintf(stderr, "%s failed, Win32 error %lu\n", step, GetLastError());
  return 1;
}

std::wstring nonce() {
  std::array<UCHAR, 16> random{};
  if (BCryptGenRandom(nullptr, random.data(), static_cast<ULONG>(random.size()), BCRYPT_USE_SYSTEM_PREFERRED_RNG) < 0)
    return {};
  std::wstring value;
  for (const auto byte : random) {
    value.push_back(L"0123456789abcdef"[byte >> 4]);
    value.push_back(L"0123456789abcdef"[byte & 15]);
  }
  return value;
}

std::wstring arg(HANDLE handle) {
  return L" " + std::to_wstring(reinterpret_cast<UINT_PTR>(handle));
}

HANDLE eventArgument(const wchar_t* value) {
  return reinterpret_cast<HANDLE>(_wcstoui64(value, nullptr, 10));
}

bool spawn(std::wstring args, const std::vector<HANDLE>& inherited, Handle& process,
    HANDLE job = nullptr, const std::array<HANDLE, 3>* stdio = nullptr) {
  wchar_t image[MAX_PATH]{};
  const auto length = GetModuleFileNameW(nullptr, image, MAX_PATH);
  if (!length || length >= MAX_PATH) return false;
  auto command = L"\"" + std::wstring(image, length) + L"\" " + args;
  SIZE_T size = 0;
  const DWORD attributes = job ? 3 : 1;
  InitializeProcThreadAttributeList(nullptr, attributes, 0, &size);
  if (!size) return false;
  std::vector<BYTE> storage(size);
  const auto list = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(storage.data());
  if (!InitializeProcThreadAttributeList(list, attributes, 0, &size)) return false;

  DWORD policy = PROCESS_CREATION_CHILD_PROCESS_RESTRICTED;
  const bool configured = UpdateProcThreadAttribute(list, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
      const_cast<HANDLE*>(inherited.data()), inherited.size() * sizeof(HANDLE), nullptr, nullptr) &&
      (!job || (UpdateProcThreadAttribute(list, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST, &job, sizeof(job), nullptr, nullptr) &&
          UpdateProcThreadAttribute(list, 0, PROC_THREAD_ATTRIBUTE_CHILD_PROCESS_POLICY, &policy, sizeof(policy), nullptr, nullptr)));
  STARTUPINFOEXW startup{};
  startup.StartupInfo.cb = sizeof(startup);
  startup.lpAttributeList = list;
  if (stdio) {
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    startup.StartupInfo.hStdInput = (*stdio)[0];
    startup.StartupInfo.hStdOutput = (*stdio)[1];
    startup.StartupInfo.hStdError = (*stdio)[2];
  }
  PROCESS_INFORMATION result{};
  const auto started = configured && CreateProcessW(image, command.data(), nullptr, nullptr, TRUE,
      (job ? DETACHED_PROCESS : CREATE_NO_WINDOW) | CREATE_SUSPENDED | EXTENDED_STARTUPINFO_PRESENT, nullptr, nullptr, &startup.StartupInfo, &result);
  DeleteProcThreadAttributeList(list);
  if (!started) return false;
  process.value = result.hProcess;
  const Handle thread(result.hThread);
  if ((!job || AttestSingleStatusProcess(job, process.value)) && ResumeThread(thread.value) == 1) return true;
  TerminateProcess(process.value, 1);
  WaitForSingleObject(process.value, kTimeout);
  return false;
}

bool createPipe(HANDLE& child, HANDLE& parent, bool parentReads) {
  SECURITY_ATTRIBUTES inheritable{sizeof(inheritable), nullptr, TRUE};
  HANDLE& read = parentReads ? parent : child;
  HANDLE& write = parentReads ? child : parent;
  return CreatePipe(&read, &write, &inheritable, 4096) && SetHandleInformation(parent, HANDLE_FLAG_INHERIT, 0);
}

int provider(bool flood, HANDLE ready) {
  auto input = GetStdHandle(STD_INPUT_HANDLE);
  auto output = GetStdHandle(STD_OUTPUT_HANDLE);
  auto error = GetStdHandle(STD_ERROR_HANDLE);
  std::array<BYTE, 4096> bytes{};
  bytes.fill(0x65);
  DWORD count = 0;
  if (!flood) {
    // More than the stderr quota. Its bytes must never reach host stdout.
    for (unsigned i = 0; i < 32; ++i) {
      if (!WriteFile(error, bytes.data(), static_cast<DWORD>(bytes.size()), &count, nullptr) ||
          count != bytes.size()) return 11;
    }
    if (!SetEvent(ready)) return 12;
    std::array<BYTE, 32> prompt{};
    DWORD read = 0;
    while (read < prompt.size()) {
      if (!ReadFile(input, prompt.data() + read, static_cast<DWORD>(prompt.size()) - read, &count, nullptr) || !count)
        return 13;
      read += count;
    }
    return WriteFile(output, prompt.data(), read, &count, nullptr) && count == read ? 0 : 14;
  }
  // The host never reads. The writer must block after the finite pipe quotas
  // are exhausted, while this process deliberately never reads its stdin.
  for (unsigned i = 0; i < 16384; ++i) {
    if (!WriteFile(output, bytes.data(), static_cast<DWORD>(bytes.size()), &count, nullptr) ||
        count != bytes.size()) return fail("provider flood");
    if (!i && !SetEvent(ready)) return fail("signal output progress");
  }
  return fail("provider flood finished without a reader");
}

bool hostRoundtrip(HANDLE pipe) {
  const Handle event(CreateEventW(nullptr, TRUE, FALSE, nullptr));
  if (!event.value) return false;
  std::array<BYTE, 32> expected{}, result{};
  for (size_t i = 0; i < expected.size(); ++i) expected[i] = static_cast<BYTE>(i * 37);
  for (const bool write : {true, false}) {
    DWORD offset = 0;
    auto& bytes = write ? expected : result;
    while (offset < bytes.size()) {
      if (!ResetEvent(event.value)) return false;
      OVERLAPPED operation{};
      operation.hEvent = event.value;
      DWORD count = 0;
      const auto size = static_cast<DWORD>(bytes.size()) - offset;
      const auto ok = write ? WriteFile(pipe, bytes.data() + offset, size, nullptr, &operation)
                            : ReadFile(pipe, bytes.data() + offset, size, nullptr, &operation);
      if (!ok) {
        if (GetLastError() != ERROR_IO_PENDING) return false;
        if (WaitForSingleObject(event.value, kTimeout) != WAIT_OBJECT_0) {
          CancelIoEx(pipe, &operation);
          GetOverlappedResult(pipe, &operation, &count, TRUE);
          return false;
        }
      }
      if (!GetOverlappedResult(pipe, &operation, &count, FALSE)) return false;
      if (!count || count > size) return false;
      offset += count;
    }
  }
  return expected == result;
}

int host(const wchar_t* name, DWORD brokerPid, std::wstring_view mode, HANDLE ready, HANDLE proceed, HANDLE returned) {
  const Handle broker(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, brokerPid));
  auto connection = StatusHostConnection::Open(name, broker.value, kTimeout, nullptr);
  if (!connection) return fail("matched status channels");
  const auto data = connection->data();
  if (mode == L"echo") {
    if (!hostRoundtrip(data)) ExitProcess(2);
    if (!SetEvent(ready)) ExitProcess(5);
  } else {
    std::vector<BYTE> bytes(1024 * 1024, 0x41);
    const Handle event(CreateEventW(nullptr, TRUE, FALSE, nullptr));
    OVERLAPPED operation{};
    operation.hEvent = event.value;
    DWORD count = 0;
    if (!event.value || WriteFile(data, bytes.data(), static_cast<DWORD>(bytes.size()), nullptr, &operation) ||
        GetLastError() != ERROR_IO_PENDING || WaitForSingleObject(event.value, 200) != WAIT_TIMEOUT ||
        !SetEvent(ready) || WaitForSingleObject(proceed, kTimeout) != WAIT_OBJECT_0) ExitProcess(3);
    if (mode == L"lost") ExitProcess(79);  // Outstanding host I/O dies with the process.
    const auto reply = connection->retire({'r'}, kTimeout, nullptr);
    // The broker must close the relay before returning retirement.
    const auto closed = WaitForSingleObject(event.value, kTimeout) == WAIT_OBJECT_0 &&
        !GetOverlappedResult(data, &operation, &count, FALSE);
    if (reply.status != InstallerFrameStatus::Complete || reply.received != std::vector<uint8_t>{'d'} ||
        !closed || WaitForSingleObject(returned, kTimeout) != WAIT_OBJECT_0) ExitProcess(4);
    return 0;
  }

  const auto reply = connection->retire({'r'}, kTimeout, nullptr);
  return reply.status == InstallerFrameStatus::Complete && reply.received == std::vector<uint8_t>{'d'} &&
      WaitForSingleObject(returned, kTimeout) == WAIT_OBJECT_0 ? 0 : fail("host retirement");
}

struct Operation {
  // The forwarding owner is destroyed first, before borrowed ends and job.
  Handle job{CreateJobObjectW(nullptr, nullptr)}, provider, host, input, output, error;
  Handle done{CreateEventW(nullptr, TRUE, FALSE, nullptr)};
  std::unique_ptr<StatusForwarding> forwarding;

  ~Operation() {
    forwarding.reset();
    if (host.value && WaitForSingleObject(host.value, 0) == WAIT_TIMEOUT) {
      TerminateProcess(host.value, 1);
      WaitForSingleObject(host.value, kTimeout);
    }
  }

  bool failed(const char* step) const {
    const auto error = GetLastError();
    DWORD hostExit = 0, providerExit = 0;
    GetExitCodeProcess(host.value, &hostExit);
    GetExitCodeProcess(provider.value, &providerExit);
    std::fprintf(stderr, "%s: host %lu, provider %lu, Win32 error %lu\n", step, hostExit, providerExit, error);
    return false;
  }

  bool stopAndDrain() {
    if (!forwarding || !forwarding->stopAndJoin()) return false;
    forwarding.reset();
    // An echoing provider can exit naturally. Flooding providers cannot finish
    // before the pipe owner is joined and the broker kills the admitted job.
    if (WaitForSingleObject(provider.value, 0) == WAIT_TIMEOUT && !TerminateJobObject(job.value, 7))
      return false;
    return WaitForHeldJobDrain(job.value, provider.value, GetTickCount64() + kTimeout);
  }
};

bool run(std::wstring_view mode) {
  const auto name = nonce();
  if (name.empty()) return false;
  auto op = std::make_shared<Operation>();
  if (!op->done.value || !ConfigureOwnedJob(op->job.value, true)) return false;
  SECURITY_ATTRIBUTES inherit{sizeof(inherit), nullptr, TRUE};
  const Handle providerReady(CreateEventW(&inherit, TRUE, FALSE, nullptr));
  const Handle hostReady(CreateEventW(&inherit, TRUE, FALSE, nullptr));
  const Handle proceed(CreateEventW(&inherit, TRUE, FALSE, nullptr));
  const Handle returned(CreateEventW(&inherit, TRUE, FALSE, nullptr));
  if (!providerReady.value || !hostReady.value || !proceed.value || !returned.value) return false;

  {
    Handle input, output, error;
    if (!createPipe(input.value, op->input.value, false) ||
        !createPipe(output.value, op->output.value, true) ||
        !createPipe(error.value, op->error.value, true)) return false;
    const std::array<HANDLE, 3> stdio{input.value, output.value, error.value};
    if (!spawn(L"--provider " + std::wstring(mode) + arg(providerReady.value),
        {input.value, output.value, error.value, providerReady.value}, op->provider, op->job.value, &stdio)) return false;
  }

  InstallerRendezvous control, data;
  if (!CreateStatusRendezvous(name.c_str(), GetCurrentProcess(), control) ||
      !CreateStatusRendezvous(name.c_str(), GetCurrentProcess(), data, RendezvousKind::StatusData) ||
      !spawn(L"--host " + name + L" " + std::to_wstring(GetCurrentProcessId()) + L" " + std::wstring(mode) +
          arg(hostReady.value) + arg(proceed.value) + arg(returned.value),
          {hostReady.value, proceed.value, returned.value}, op->host)) return false;
  auto acceptedData = AcceptStatusRendezvous(data, GetCurrentProcess(), op->host.value, kTimeout, nullptr, RendezvousKind::StatusData);
  auto acceptedControl = AcceptStatusRendezvous(control, GetCurrentProcess(), op->host.value, kTimeout, nullptr);
  if (!acceptedData || !acceptedControl) return op->failed("authenticate relay endpoints");
  op->forwarding = StatusForwarding::Start(std::move(acceptedData), op->host.value,
      op->input.value, op->output.value, op->error.value);
  if (!op->forwarding) return op->failed("start forwarding");
  const bool flood = mode != L"echo";
  const bool lost = mode == L"lost";
  if (WaitForSingleObject(providerReady.value, kTimeout) != WAIT_OBJECT_0)
    return op->failed("provider did not complete its first write");
  if (WaitForSingleObject(hostReady.value, kTimeout) != WAIT_OBJECT_0)
    return op->failed("host did not complete expected data step");
  if (flood && WaitForSingleObject(op->provider.value, 0) != WAIT_TIMEOUT)
    return op->failed("flooding provider exited before retirement");
  if (flood && !lost && !SetEvent(proceed.value)) return false;
  // Give the control worker a pending read before the abrupt host exit.
  std::thread interrupt;
  if (lost) interrupt = std::thread([&] { Sleep(200); SetEvent(proceed.value); });

  const auto status = RespondLocalFrame(acceptedControl->takeFixturePipe(), op->host.value, nullptr, kTimeout, {
    4096,
    [op, lost](const std::vector<uint8_t>& request) -> std::vector<uint8_t> {
      return !lost && request == std::vector<uint8_t>{'r'} && op->stopAndDrain()
          ? std::vector<uint8_t>{'d'} : std::vector<uint8_t>{};
    },
    [op, lost] { if (lost && op->stopAndDrain()) SetEvent(op->done.value); },
  });
  if (interrupt.joinable()) interrupt.join();
  SetEvent(returned.value);
  if (WaitForSingleObject(op->host.value, kTimeout) != WAIT_OBJECT_0) {
    TerminateProcess(op->host.value, 1);
    WaitForSingleObject(op->host.value, kTimeout);
    return op->failed("host did not exit");
  }
  DWORD hostExit = 0, providerExit = 0;
  if (lost && WaitForSingleObject(op->done.value, kTimeout) != WAIT_OBJECT_0) return op->failed("interruption did not drain job");
  const bool ok = GetExitCodeProcess(op->host.value, &hostExit) && hostExit == (lost ? 79ul : 0ul) &&
      GetExitCodeProcess(op->provider.value, &providerExit) && (flood ? providerExit == 7 : providerExit != STILL_ACTIVE) &&
      (lost ? status == InstallerFrameStatus::PeerGone : status == InstallerFrameStatus::Complete);
  if (!ok) std::fprintf(stderr, "terminal control state %d\n", static_cast<int>(status));
  return ok || op->failed("unexpected terminal state");
}
}  // namespace

int wmain(int argc, wchar_t** argv) {
  if (argc == 4 && std::wstring_view(argv[1]) == L"--provider")
    return provider(std::wstring_view(argv[2]) != L"echo", eventArgument(argv[3]));
  if (argc == 8 && std::wstring_view(argv[1]) == L"--host")
    return host(argv[2], wcstoul(argv[3], nullptr, 10), argv[4],
        eventArgument(argv[5]), eventArgument(argv[6]), eventArgument(argv[7]));
  if (argc != 1) return 2;
  if (!run(L"echo")) return fail("binary round trip and stderr separation");
  std::puts("Binary round trip and separated diagnostics passed.");
  if (!run(L"retire")) return fail("retirement under bidirectional backpressure");
  std::puts("Retirement with both directions under backpressure passed.");
  if (!run(L"lost")) return fail("host exit under bidirectional backpressure");
  std::puts("Host exit with both directions under backpressure passed.");
  return 0;
}
