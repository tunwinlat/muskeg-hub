#define WIN32_LEAN_AND_MEAN
#include "status-broker.h"

namespace muskeg::windows {
RegisteredStatusBroker::RegisteredStatusBroker(
    std::unique_ptr<StatusJournal> registry, HANDLE host, std::string peerInstance)
    : registry_(std::move(registry)), host_(host), peerInstance_(std::move(peerInstance)) {}

RegisteredStatusBroker::~RegisteredStatusBroker() {
  disconnect();
  CloseHandle(host_);
}

std::unique_ptr<RegisteredStatusBroker> RegisteredStatusBroker::Open(
    HANDLE admittedHost, std::string peerInstance) {
  if (!admittedHost || !statusControlText(peerInstance)) return {};
  HANDLE host = nullptr;
  if (!DuplicateHandle(GetCurrentProcess(), admittedHost, GetCurrentProcess(), &host,
      SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, 0))
    return {};
  // Pin the authenticated process before opening or replaying the registry.
  struct Close { void operator()(void* value) const { CloseHandle(value); } };
  std::unique_ptr<void, Close> held(host);
  if (!GetProcessId(host) || WaitForSingleObject(host, 0) != WAIT_TIMEOUT) return {};
  auto registry = StatusJournal::Open(OpenInstalledStatusRegistryAnchor());
  if (!registry || WaitForSingleObject(host, 0) != WAIT_TIMEOUT) return {};
  auto broker = std::unique_ptr<RegisteredStatusBroker>(
      new RegisteredStatusBroker(std::move(registry), host, std::move(peerInstance)));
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
}  // namespace muskeg::windows
