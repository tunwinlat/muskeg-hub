#define WIN32_LEAN_AND_MEAN
#include "status-broker.h"
#include "installer-peer.h"

namespace muskeg::windows {
namespace {
struct Close {
  void operator()(void* value) const { if (value != INVALID_HANDLE_VALUE) CloseHandle(value); }
};
constexpr size_t kStatusControlLimit = 4096;
}

RegisteredStatusBroker::RegisteredStatusBroker(
    std::unique_ptr<StatusJournal> registry, HANDLE pipe, HANDLE host, std::string peerInstance)
    : registry_(std::move(registry)), control_(pipe), host_(host), peerInstance_(std::move(peerInstance)) {}

RegisteredStatusBroker::~RegisteredStatusBroker() {
  disconnect();
  if (control_) CloseHandle(control_);
  CloseHandle(host_);
}

std::unique_ptr<RegisteredStatusBroker> RegisteredStatusBroker::Open(
    std::unique_ptr<StatusServerPipe> control, HANDLE admittedHost, std::string peerInstance) {
  if (!control || !admittedHost || !statusControlText(peerInstance)) return {};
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
      new RegisteredStatusBroker(std::move(registry), statusPipe, host, std::move(peerInstance)));
  control->release();
  held.release();
  return broker;
}

bool RegisteredStatusBroker::hostAlive() const {
  return !disconnected_ && WaitForSingleObject(host_, 0) == WAIT_TIMEOUT;
}

bool RegisteredStatusBroker::start(HostStatusGrant grant, std::wstring profileId,
                                  std::unique_ptr<AdmittedImage> image, LaunchStatus& status) {
  status = LaunchStatus::InvalidInput;
  if (operation_ || !hostAlive() || grant.peerInstance != peerInstance_ ||
      !statusControlText(grant.attachment) || !image || image->vendor() != grant.provider ||
      !image->hasProtectedRuntimeDirectory()) return false;
  identity_ = {grant.provider, grant.workspaceId, std::move(profileId), grant.launchId};
  if (!registry_->reserve(identity_) || !hostAlive()) return false;
  auto scope = AdmitPreparedScope(grant.workspaceId, grant.launchId);
  if (!scope) return false;
  if (!hostAlive()) {
    scope->deleteProfileAfterDrain();
    return false;
  }
  operation_ = StartBoundStatusOperation(grant, std::move(image), std::move(scope), status);
  if (operation_ && !hostAlive()) {
    disconnect();
    status = LaunchStatus::FailedCleanupIncomplete;
  }
  return static_cast<bool>(operation_);
}

std::string RegisteredStatusBroker::retire(std::string_view frame) {
  if (!operation_) return {};
  if (!hostAlive()) { disconnect(); return {}; }
  auto operation = std::move(operation_);
  auto reply = operation->handle(frame);
  // EOF, malformed input, failed cleanup and a failed commit cannot publish
  // release authority. Only this exact owned operation may settle the record.
  if (reply.empty() || operation->retirement() != StatusRetirement::Drained) return reply;
  if (!hostAlive() || !registry_->settleDrained(identity_) || !hostAlive()) return {};
  return reply;
}

void RegisteredStatusBroker::disconnect() {
  disconnected_ = true;
  operation_.reset();  // Revokes and drains; an interrupted exchange retains its journal hold.
}

InstallerFrameStatus ServeStatusRetirement(std::unique_ptr<RegisteredStatusBroker> broker,
    std::unique_ptr<StatusForwarding> forwarding, DWORD timeoutMs, HANDLE abort) {
  struct Owner {
    std::unique_ptr<RegisteredStatusBroker> broker;
    std::unique_ptr<StatusForwarding> forwarding;
    ~Owner() { stop(); }
    void stop() noexcept {
      if (!forwarding) return;
      forwarding->stopAndJoin();
      forwarding.reset();
    }
  };
  Owner supplied{std::move(broker), std::move(forwarding)};
  if (!supplied.broker || !supplied.forwarding || !supplied.broker->control_) return InstallerFrameStatus::Refused;
  auto owner = std::make_shared<Owner>();
  owner->broker = std::move(supplied.broker);
  owner->forwarding = std::move(supplied.forwarding);
  LocalFrameResponder responder{kStatusControlLimit,
      [owner](const std::vector<uint8_t>& input) {
        owner->stop();
        const std::string frame(input.begin(), input.end());
        const auto response = owner->broker->retire(frame);
        return std::vector<uint8_t>(response.begin(), response.end());
      },
      [owner]() {
        owner->stop();
        owner->broker->disconnect();
      }};
  const auto pipe = std::exchange(owner->broker->control_, nullptr);
  return RespondLocalFrame(pipe, owner->broker->host_, abort, timeoutMs, std::move(responder));
}
}  // namespace muskeg::windows
