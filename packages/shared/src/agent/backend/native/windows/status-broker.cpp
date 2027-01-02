#define WIN32_LEAN_AND_MEAN
#include "status-broker.h"
#include "installer-peer.h"

namespace muskeg::windows {
namespace {
struct Close {
  void operator()(void* value) const { if (value != INVALID_HANDLE_VALUE) CloseHandle(value); }
};
}

RegisteredStatusBroker::RegisteredStatusBroker(
    std::unique_ptr<StatusJournal> registry, HANDLE pipe, HANDLE host, std::string peerInstance, std::wstring pipeNonce)
    : registry_(std::move(registry)), control_(pipe), host_(host), peerInstance_(std::move(peerInstance)),
      pipeNonce_(std::move(pipeNonce)) {}

RegisteredStatusBroker::~RegisteredStatusBroker() {
  disconnect();
  if (control_) CloseHandle(control_);
  CloseHandle(host_);
}

std::unique_ptr<RegisteredStatusBroker> RegisteredStatusBroker::Open(
    std::unique_ptr<StatusServerPipe> control, HANDLE admittedHost, std::string peerInstance) {
  if (!control || control->kind_ != RendezvousKind::StatusControl || !admittedHost || !statusControlText(peerInstance)) return {};
  const auto statusPipe = control->value_;
  if (statusPipe == INVALID_HANDLE_VALUE ||
      !SetHandleInformation(statusPipe, HANDLE_FLAG_INHERIT, 0)) return {};
  HANDLE host = nullptr;
  if (!DuplicateHandle(GetCurrentProcess(), admittedHost, GetCurrentProcess(), &host,
      SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, 0))
    return {};
  // Pin the authenticated process before opening or replaying the registry.
  std::unique_ptr<void, Close> held(host);
  if (!VerifyInstallerPipeClient(statusPipe, host)) return {};
  auto registry = StatusJournal::Open(OpenInstalledStatusRegistryAnchor());
  if (!registry || WaitForSingleObject(host, 0) != WAIT_TIMEOUT) return {};
  auto broker = std::unique_ptr<RegisteredStatusBroker>(
      new RegisteredStatusBroker(std::move(registry), statusPipe, host, std::move(peerInstance), control->nonce_));
  control->release();
  held.release();
  return broker;
}

bool RegisteredStatusBroker::hostAlive() const {
  return !disconnected_ && WaitForSingleObject(host_, 0) == WAIT_TIMEOUT;
}

bool RegisteredStatusBroker::start(HostStatusGrant grant, std::wstring profileId,
                                  std::unique_ptr<AdmittedImage> image, std::unique_ptr<StatusServerPipe> data,
                                  LaunchStatus& status, HANDLE abort) {
  const auto current = [&] { return hostAlive() && (!abort || WaitForSingleObject(abort, 0) == WAIT_TIMEOUT); };
  status = LaunchStatus::InvalidInput;
  if (operation_ || !current() || grant.peerInstance != peerInstance_ ||
      !statusControlText(grant.attachment) || !image || image->vendor() != grant.provider ||
      !image->hasProtectedRuntimeDirectory() || !data || data->kind_ != RendezvousKind::StatusData ||
      data->nonce_ != pipeNonce_ || !VerifyInstallerPipeClient(data->value_, host_)) return false;
  identity_ = {grant.provider, grant.workspaceId, std::move(profileId), grant.launchId};
  if (!current() || !registry_->reserve(identity_) || !current()) return false;
  auto scope = AdmitPreparedScope(grant.workspaceId, grant.launchId);
  if (!scope) return false;
  if (!current()) {
    scope->deleteProfileAfterDrain();
    return false;
  }
  operation_ = StartBoundStatusOperation(grant, std::move(image), std::move(scope), status);
  if (!operation_) return false;
  if (current()) {
    forwarding_ = StatusForwarding::Start(std::move(data), host_,
        operation_->input(), operation_->output(), operation_->error());
  }
  if (!forwarding_ || !current()) {
    disconnect();
    status = LaunchStatus::FailedCleanupIncomplete;
  }
  return static_cast<bool>(operation_);
}

std::string RegisteredStatusBroker::retire(std::string_view frame) {
  if (!operation_) return {};
  if (!hostAlive()) { disconnect(); return {}; }
  const auto forwardingClosed = stopForwarding();
  auto operation = std::move(operation_);
  auto reply = operation->handle(frame);
  // EOF, malformed input, failed cleanup and a failed commit cannot publish
  // release authority. Only this exact owned operation may settle the record.
  if (!forwardingClosed) return {};
  if (reply.empty() || operation->retirement() != StatusRetirement::Drained) return reply;
  if (!hostAlive() || !registry_->settleDrained(identity_) || !hostAlive()) return {};
  return reply;
}

bool RegisteredStatusBroker::stopForwarding() {
  if (!forwarding_) return true;
  const auto closed = forwarding_->stopAndJoin();
  forwarding_.reset();
  return closed;
}

void RegisteredStatusBroker::disconnect() {
  disconnected_ = true;
  stopForwarding();
  operation_.reset();  // Revokes and drains; an interrupted exchange retains its journal hold.
}

InstallerFrameStatus ServeStatusOperation(std::unique_ptr<RegisteredStatusBroker> broker,
    HostStatusGrant grant, std::wstring profileId, std::unique_ptr<AdmittedImage> image,
    std::unique_ptr<StatusServerPipe> dataPipe, LaunchStatus& launchStatus, DWORD timeoutMs, HANDLE abort) {
  launchStatus = LaunchStatus::InvalidInput;
  if (!broker || !timeoutMs || timeoutMs > 30000) return InstallerFrameStatus::Refused;
  if (abort && WaitForSingleObject(abort, 0) != WAIT_TIMEOUT) return InstallerFrameStatus::Cancelled;
  auto owner = std::shared_ptr<RegisteredStatusBroker>(std::move(broker));
  if (!owner->start(std::move(grant), std::move(profileId), std::move(image), std::move(dataPipe), launchStatus, abort)) {
    return abort && WaitForSingleObject(abort, 0) == WAIT_OBJECT_0
        ? InstallerFrameStatus::Cancelled : InstallerFrameStatus::Refused;
  }
  LocalFrameResponder responder{kStatusControlFrameMax,
      [owner](const std::vector<uint8_t>& input) {
        const std::string frame(input.begin(), input.end());
        const auto response = owner->retire(frame);
        return std::vector<uint8_t>(response.begin(), response.end());
      },
      [owner]() { owner->disconnect(); }};
  const auto pipe = std::exchange(owner->control_, nullptr);
  return RespondLocalFrame(pipe, owner->host_, abort, timeoutMs, std::move(responder));
}
}  // namespace muskeg::windows
