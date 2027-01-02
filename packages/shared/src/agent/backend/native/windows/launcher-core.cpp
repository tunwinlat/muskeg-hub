#define WIN32_LEAN_AND_MEAN
#define _WIN32_WINNT 0x0A00
#include "launcher-core.h"
#include "scope-admission.h"
#include "scope-token-policy.h"
#include <algorithm>
#include <cstdio>
#include <iterator>
#include <string>
#include <vector>

namespace muskeg::windows {
namespace {
void FixtureDiagnostic(const char* stage) {
#ifdef MUSKEG_LAUNCHER_FIXTURE_DIAGNOSTICS
  std::fprintf(stderr, "launcher fixture: %s\n", stage);
#else
  static_cast<void>(stage);
#endif
}
struct Handle {
  HANDLE value = nullptr;
  ~Handle() { if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value); }
  Handle() = default;
  Handle(const Handle&) = delete;
  Handle& operator=(const Handle&) = delete;
};
struct Attributes {
  std::vector<BYTE> storage;
  LPPROC_THREAD_ATTRIBUTE_LIST value = nullptr;
  ~Attributes() { if (value) DeleteProcThreadAttributeList(value); }
  bool init(DWORD count) {
    SIZE_T size = 0;
    InitializeProcThreadAttributeList(nullptr, count, 0, &size);
    if (!size) return false;
    storage.resize(size);
    auto p = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(storage.data());
    if (!InitializeProcThreadAttributeList(p, count, 0, &size)) return false;
    value = p; return true;
  }
};
bool makePipe(Handle& read, Handle& write, bool parentReads) {
  SECURITY_ATTRIBUTES sa{}; sa.nLength = sizeof(sa); sa.bInheritHandle = TRUE;
  if (!CreatePipe(&read.value, &write.value, &sa, 0)) return false;
  HANDLE parent = parentReads ? read.value : write.value;
  return SetHandleInformation(parent, HANDLE_FLAG_INHERIT, 0) != FALSE;
}
bool tokenMatches(HANDLE process, PSID expected) {
  Handle token;
  if (!expected || !IsValidSid(expected) || !OpenProcessToken(process, TOKEN_QUERY, &token.value)) return false;
  DWORD size = 0;
  GetTokenInformation(token.value, TokenAppContainerSid, nullptr, 0, &size);
  if (!size) return false;
  std::vector<BYTE> bytes(size);
  if (!GetTokenInformation(token.value, TokenAppContainerSid, bytes.data(), size, &size)) return false;
  auto sid = reinterpret_cast<TOKEN_APPCONTAINER_INFORMATION*>(bytes.data())->TokenAppContainer;
  if (!sid || !EqualSid(sid, expected)) return false;
  size = 0; GetTokenInformation(token.value, TokenCapabilities, nullptr, 0, &size);
  if (!size) return false;
  bytes.resize(size);
  return GetTokenInformation(token.value, TokenCapabilities, bytes.data(), size, &size) &&
      reinterpret_cast<TOKEN_GROUPS*>(bytes.data())->GroupCount == 0;
}
bool environment(const PreparedScope& scope, std::vector<wchar_t>& out) {
  wchar_t windows[32768]; UINT n = GetWindowsDirectoryW(windows, 32768);
  if (!n || n >= 32768 || scope.providerProfile().empty() || scope.workspace().empty() || scope.callerLocalAppData().empty()) return false;
  // An explicit block prevents inheritance of host credentials or switches.
  const std::wstring profile = scope.providerProfile();
  const std::wstring entries[] = {L"LOCALAPPDATA=" + scope.callerLocalAppData(), L"SystemRoot=" + std::wstring(windows, n),
      L"TEMP=" + profile, L"TMP=" + profile, L"USERPROFILE=" + profile};
  for (const auto& entry : entries) { out.insert(out.end(), entry.begin(), entry.end()); out.push_back(0); }
  out.push_back(0); return true;
}
bool jobEmpty(HANDLE job) {
  JOBOBJECT_BASIC_ACCOUNTING_INFORMATION info{};
  return QueryInformationJobObject(job, JobObjectBasicAccountingInformation, &info, sizeof(info), nullptr) && !info.ActiveProcesses;
}

std::wstring systemDirectory() {
  wchar_t path[MAX_PATH]{};
  const auto length = GetSystemDirectoryW(path, static_cast<UINT>(std::size(path)));
  if (!length || length >= std::size(path)) return {};
  return std::wstring(path, length);
}

bool imageLoadPolicyMatches(HANDLE process) {
  PROCESS_MITIGATION_IMAGE_LOAD_POLICY policy{};
  return GetProcessMitigationPolicy(process, ProcessImageLoadPolicy, &policy, sizeof(policy)) &&
      policy.NoRemoteImages && policy.NoLowMandatoryLabelImages && policy.PreferSystem32Images;
}
}  // namespace

struct LaunchedProcess::State {
  std::unique_ptr<AdmittedImage> image;
  std::unique_ptr<PreparedScope> scope;
  Handle job;
  Handle process;
  Handle thread;
  Handle parentInput;
  Handle parentOutput;
  Handle parentError;
  bool drained = false;
  bool profileDeleted = false;
  bool resumed = false;
  bool singleProcessAttested = false;
  bool terminationFailed = false;
};
LaunchedProcess::LaunchedProcess(std::unique_ptr<State> state) : state_(std::move(state)) {}
LaunchedProcess::~LaunchedProcess() { if (state_) cancelAndDrain(10000); }
bool LaunchedProcess::running() const {
  return state_ && state_->process.value && WaitForSingleObject(state_->process.value, 0) == WAIT_TIMEOUT;
}
HANDLE LaunchedProcess::input() const { return state_ ? state_->parentInput.value : nullptr; }
HANDLE LaunchedProcess::output() const { return state_ ? state_->parentOutput.value : nullptr; }
HANDLE LaunchedProcess::error() const { return state_ ? state_->parentError.value : nullptr; }
const std::wstring& LaunchedProcess::protocolCwd() const { return state_->scope->workspace(); }
bool LaunchedProcess::revokeProtocol() {
  if (!state_) return false;
  bool ok = true;
  for (auto* pipe : {&state_->parentInput, &state_->parentOutput, &state_->parentError}) {
    if (pipe->value && pipe->value != INVALID_HANDLE_VALUE) {
      if (CloseHandle(pipe->value)) pipe->value = nullptr;
      else ok = false;  // Retain ownership for the handle destructor to retry.
    }
  }
  return ok;
}
bool LaunchedProcess::cancelAndDrain(DWORD timeoutMs) {
  if (!state_) return false;
  if (state_->profileDeleted) return true;
  if (state_->terminationFailed) return false;
  const ULONGLONG end = GetTickCount64() + timeoutMs;
  if (state_->job.value && !state_->drained) {
    if (!TerminateJobObject(state_->job.value, 1)) {
      // Preserve the incomplete result across retries, including destruction.
      // The held handle cannot be reused for another process.
      state_->terminationFailed = true;
      if (state_->process.value && WaitForSingleObject(state_->process.value, 0) == WAIT_TIMEOUT) {
        if (TerminateProcess(state_->process.value, 1))
          WaitForSingleObject(state_->process.value, std::min<DWORD>(timeoutMs, 10000));
      }
      return false;
    }
    // The creation attribute should already place the process in the job.
    // If that invariant failed, terminate the separately held process too.
    BOOL member = FALSE;
    if (state_->process.value && (!IsProcessInJob(state_->process.value, state_->job.value, &member) || !member)) {
      if (WaitForSingleObject(state_->process.value, 0) == WAIT_TIMEOUT && !TerminateProcess(state_->process.value, 1)) return false;
    }
    for (;;) {
      if (jobEmpty(state_->job.value) && (!state_->process.value || WaitForSingleObject(state_->process.value, 0) == WAIT_OBJECT_0)) {
        state_->drained = true; break;
      }
      const ULONGLONG now = GetTickCount64();
      if (now >= end) return false;
      Sleep(static_cast<DWORD>(std::min<ULONGLONG>(10, end - now)));
    }
  } else if (!state_->job.value) state_->drained = true;
  // Active-zero is not a descendant handle barrier. Only the attested
  // single-process policy permits cleanup after the held leader signals.
  if ((state_->resumed && !state_->singleProcessAttested) || !state_->drained || !state_->scope || !state_->scope->deleteProfileAfterDrain()) return false;
  state_->profileDeleted = true;
  return true;
}

std::unique_ptr<LaunchedProcess> LaunchPrepared(std::unique_ptr<AdmittedImage> image,
    std::unique_ptr<PreparedScope> scope, LaunchStatus& status, ProcessPolicy processPolicy) {
  status = LaunchStatus::InvalidInput;
  if (!scope) return nullptr;
  if (processPolicy != ProcessPolicy::UnrestrictedTree && processPolicy != ProcessPolicy::SingleProcess) {
    status = scope->deleteProfileAfterDrain() ? LaunchStatus::FailedCleanupComplete : LaunchStatus::FailedCleanupIncomplete;
    return nullptr;
  }
  if (!image) {
    status = scope->deleteProfileAfterDrain() ? LaunchStatus::FailedCleanupComplete : LaunchStatus::FailedCleanupIncomplete;
    return nullptr;
  }
  const auto protocolCommand = protocolCommandFor(image->vendor());
  if (!protocolCommand) {
    status = scope->deleteProfileAfterDrain() ? LaunchStatus::FailedCleanupComplete : LaunchStatus::FailedCleanupIncomplete;
    return nullptr;
  }
  if (!image->hasProtectedRuntimeDirectory()) {
    status = scope->deleteProfileAfterDrain() ? LaunchStatus::RuntimeRootRefusedCleanupComplete
                                            : LaunchStatus::RuntimeRootRefusedCleanupIncomplete;
    return nullptr;
  }
  auto state = std::make_unique<LaunchedProcess::State>();
  state->image = std::move(image); state->scope = std::move(scope);
  // The guard terminates any created process and attempts profile cleanup on
  // every failure, including failed verification or thread resume.
  auto result = std::unique_ptr<LaunchedProcess>(new LaunchedProcess(std::move(state)));
  auto& s = *result->state_;
  auto fail = [&](PackageAccessPolicy policy = PackageAccessPolicy::Match) -> std::unique_ptr<LaunchedProcess> {
    const bool clean = result->cancelAndDrain(10000);
    if (policy == PackageAccessPolicy::Unavailable)
      status = clean ? LaunchStatus::LpacProofUnavailableCleanupComplete : LaunchStatus::LpacProofUnavailableCleanupIncomplete;
    else if (policy == PackageAccessPolicy::Mismatch)
      status = clean ? LaunchStatus::LpacPolicyMismatchCleanupComplete : LaunchStatus::LpacPolicyMismatchCleanupIncomplete;
    else status = clean ? LaunchStatus::FailedCleanupComplete : LaunchStatus::FailedCleanupIncomplete;
    return nullptr;
  };
  std::vector<wchar_t> env;
  // The writable workspace is passed over the provider protocol separately.
  // Starting there would put it in the default unpackaged DLL search order.
  const auto launchDirectory = systemDirectory();
  Handle in, out, err;
  if (launchDirectory.empty() || !environment(*s.scope, env) || !makePipe(in, s.parentInput, false) ||
      !makePipe(s.parentOutput, out, true) || !makePipe(s.parentError, err, true)) return fail();
  s.job.value = CreateJobObjectW(nullptr, nullptr);
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
  limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
  if (processPolicy == ProcessPolicy::SingleProcess) {
    limits.BasicLimitInformation.LimitFlags |= JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
    limits.BasicLimitInformation.ActiveProcessLimit = 1;
  }
  if (!s.job.value || !SetInformationJobObject(s.job.value, JobObjectExtendedLimitInformation, &limits, sizeof(limits))) return fail();
  HANDLE jobs[] = {s.job.value}; HANDLE inherited[] = {in.value, out.value, err.value};
  SECURITY_CAPABILITIES caps{}; caps.AppContainerSid = s.scope->packageSid();
  DWORD policy = PROCESS_CREATION_ALL_APPLICATION_PACKAGES_OPT_OUT;
  DWORD childPolicy = PROCESS_CREATION_CHILD_PROCESS_RESTRICTED;
  DWORD64 imageLoadPolicy = PROCESS_CREATION_MITIGATION_POLICY_IMAGE_LOAD_NO_REMOTE_ALWAYS_ON |
      PROCESS_CREATION_MITIGATION_POLICY_IMAGE_LOAD_NO_LOW_LABEL_ALWAYS_ON |
      PROCESS_CREATION_MITIGATION_POLICY_IMAGE_LOAD_PREFER_SYSTEM32_ALWAYS_ON;
  // Attribute values are borrowed until DeleteProcThreadAttributeList.
  // Declare their owner after the backing storage so it is destroyed first.
  Attributes attrs;
  if (!attrs.init(processPolicy == ProcessPolicy::SingleProcess ? 6 : 5) ||
      !UpdateProcThreadAttribute(attrs.value, 0, PROC_THREAD_ATTRIBUTE_MITIGATION_POLICY,
          &imageLoadPolicy, sizeof(imageLoadPolicy), nullptr, nullptr)) return fail();
  if (processPolicy == ProcessPolicy::SingleProcess &&
      !UpdateProcThreadAttribute(attrs.value, 0, PROC_THREAD_ATTRIBUTE_CHILD_PROCESS_POLICY,
          &childPolicy, sizeof(childPolicy), nullptr, nullptr)) return fail();
  if (!caps.AppContainerSid || !IsValidSid(caps.AppContainerSid) ||
      !UpdateProcThreadAttribute(attrs.value, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST, jobs, sizeof(jobs), nullptr, nullptr) ||
      !UpdateProcThreadAttribute(attrs.value, 0, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, &caps, sizeof(caps), nullptr, nullptr) ||
      !UpdateProcThreadAttribute(attrs.value, 0, PROC_THREAD_ATTRIBUTE_ALL_APPLICATION_PACKAGES_POLICY, &policy, sizeof(policy), nullptr, nullptr) ||
      !UpdateProcThreadAttribute(attrs.value, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, inherited, sizeof(inherited), nullptr, nullptr)) return fail();
  STARTUPINFOEXW startup{}; startup.StartupInfo.cb = sizeof(startup);
  startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
  startup.StartupInfo.hStdInput = in.value; startup.StartupInfo.hStdOutput = out.value; startup.StartupInfo.hStdError = err.value;
  startup.lpAttributeList = attrs.value;
  std::wstring command = L"\"" + s.image->path() + L"\" " + protocolCommand;
  PROCESS_INFORMATION process{};
  // Single-process launches use detached console mode with the same inherited stdio pipes.
  const DWORD consoleFlags = processPolicy == ProcessPolicy::SingleProcess ? DETACHED_PROCESS : CREATE_NO_WINDOW;
  if (!CreateProcessW(s.image->path().c_str(), command.data(), nullptr, nullptr, TRUE,
      CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | consoleFlags | EXTENDED_STARTUPINFO_PRESENT,
      env.data(), launchDirectory.c_str(), &startup.StartupInfo, &process)) return fail();
  s.process.value = process.hProcess; s.thread.value = process.hThread;
  BOOL inJob = FALSE;
  if (!process.dwProcessId || GetProcessId(s.process.value) != process.dwProcessId ||
      WaitForSingleObject(s.process.value, 0) != WAIT_TIMEOUT ||
      !IsProcessInJob(s.process.value, s.job.value, &inJob) || !inJob ||
      !tokenMatches(s.process.value, s.scope->packageSid()) || !s.image->matchesProcess(s.process.value)) return fail();
  const auto access = CheckPackageAccessPolicy(s.process.value, s.scope->packageSid(), s.scope->userSid());
  if (access != PackageAccessPolicy::Match) return fail(access);
  if (!imageLoadPolicyMatches(s.process.value)) {
    FixtureDiagnostic("image-load mitigation attestation failed");
    return fail();
  }
  if (processPolicy == ProcessPolicy::SingleProcess) {
    PROCESS_MITIGATION_CHILD_PROCESS_POLICY child{};
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION observed{};
    if (!GetProcessMitigationPolicy(s.process.value, ProcessChildProcessPolicy, &child, sizeof(child)) ||
        !child.NoChildProcessCreation || child.AllowSecureProcessCreation ||
        !QueryInformationJobObject(s.job.value, JobObjectExtendedLimitInformation, &observed, sizeof(observed), nullptr) ||
        (observed.BasicLimitInformation.LimitFlags & (JOB_OBJECT_LIMIT_ACTIVE_PROCESS | JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE)) !=
            (JOB_OBJECT_LIMIT_ACTIVE_PROCESS | JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE) ||
        (observed.BasicLimitInformation.LimitFlags & (JOB_OBJECT_LIMIT_BREAKAWAY_OK | JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK)) ||
        observed.BasicLimitInformation.ActiveProcessLimit != 1) {
      FixtureDiagnostic("single-process attestation failed");
      return fail();
    }
    s.singleProcessAttested = true;
    FixtureDiagnostic("single-process policy attested");
  }
  // Treat even an unexpected resume result as possibly running: its scope must
  // remain quarantined unless the bounded single-process policy was attested.
  s.resumed = true;
  if (ResumeThread(s.thread.value) != 1) return fail();
  status = LaunchStatus::Started;
  return result;
}

StatusOperation::StatusOperation(std::unique_ptr<LaunchedProcess> process) : process_(std::move(process)) {}
StatusOperation::~StatusOperation() { revoke(); drain(); }
HANDLE StatusOperation::input() const { return state_ == StatusRetirement::Active ? process_->input() : nullptr; }
HANDLE StatusOperation::output() const { return state_ == StatusRetirement::Active ? process_->output() : nullptr; }
HANDLE StatusOperation::error() const { return state_ == StatusRetirement::Active ? process_->error() : nullptr; }
const std::wstring& StatusOperation::protocolCwd() const { return process_->protocolCwd(); }
void StatusOperation::revoke() {
  if (state_ != StatusRetirement::Active) return;
  state_ = process_->revokeProtocol() ? StatusRetirement::Revoked : StatusRetirement::Quarantined;
}
StatusRetirement StatusOperation::drain() {
  if (state_ == StatusRetirement::Active) revoke();
  if (!retirementAttempted_) {
    retirementAttempted_ = true;
    const bool retired = process_->cancelAndDrain(10000);
    // A failed revocation stays quarantined even if the job later drains.
    if (state_ == StatusRetirement::Revoked)
      state_ = retired ? StatusRetirement::Drained : StatusRetirement::Quarantined;
  }
  return state_;
}
std::unique_ptr<StatusOperation> StartStatusOperation(std::unique_ptr<AdmittedImage> image,
    std::unique_ptr<PreparedScope> scope, LaunchStatus& status) {
  auto process = LaunchPrepared(std::move(image), std::move(scope), status, ProcessPolicy::SingleProcess);
  if (!process) return nullptr;
  return std::unique_ptr<StatusOperation>(new StatusOperation(std::move(process)));
}
std::string BoundStatusOperation::handle(std::string_view frame) {
  struct Owner {
    StatusOperation& operation;
    void revoke() { operation.revoke(); }
    bool drain() { return operation.drain() == StatusRetirement::Drained; }
  } owner{*operation_};
  return handler_.handle(owner, frame);
}

static std::string strictUtf8(const std::wstring& value) {
  if (value.empty() || value.size() > 32767) return {};
  const int length = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, value.data(),
      static_cast<int>(value.size()), nullptr, 0, nullptr, nullptr);
  if (!length) return {};
  std::string result(static_cast<size_t>(length), '\0');
  if (WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, value.data(), static_cast<int>(value.size()),
      result.data(), length, nullptr, nullptr) != length) return {};
  return result;
}

std::unique_ptr<BoundStatusOperation> StartBoundStatusOperation(const HostStatusGrant& grant,
    std::unique_ptr<AdmittedImage> image, std::unique_ptr<PreparedScope> scope, LaunchStatus& status) {
  status = LaunchStatus::InvalidInput;
  if (!scope) return nullptr;
  auto refuse = [&]() -> std::unique_ptr<BoundStatusOperation> {
    status = scope->deleteProfileAfterDrain() ? LaunchStatus::FailedCleanupComplete : LaunchStatus::FailedCleanupIncomplete;
    return nullptr;
  };
  if (!image || image->vendor() != grant.provider || scope->workspaceId() != grant.workspaceId ||
      scope->launchId() != grant.launchId) return refuse();
  StatusControlBinding binding{grant.peerInstance, grant.provider == Vendor::Muse ? "muse" : "antigravity",
      strictUtf8(scope->workspace()), strictUtf8(scope->providerProfile()), grant.attachment, strictUtf8(scope->launchId())};
  if (statusControlFrame(binding, "revoke").empty()) return refuse();
  auto operation = StartStatusOperation(std::move(image), std::move(scope), status);
  if (!operation) return nullptr;
  return std::unique_ptr<BoundStatusOperation>(new BoundStatusOperation(std::move(operation), std::move(binding)));
}
}  // namespace muskeg::windows
