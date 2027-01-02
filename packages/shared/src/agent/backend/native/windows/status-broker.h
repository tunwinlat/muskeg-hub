#pragma once

#include "launcher-core.h"
#include "status-journal.h"

namespace muskeg::windows {
// The trusted native transport owns one serialized worker and this object.
// It authenticates the host and grant before calling here, and cancels and
// joins all forwarding before retirement, disconnect, or destruction.
class RegisteredStatusBroker {
 public:
  // The transport retains the authenticated source handle through this call.
  static std::unique_ptr<RegisteredStatusBroker> Open(HANDLE admittedHost, std::string peerInstance);
  ~RegisteredStatusBroker();
  RegisteredStatusBroker(const RegisteredStatusBroker&) = delete;
  RegisteredStatusBroker& operator=(const RegisteredStatusBroker&) = delete;

  const std::vector<RecoveredStatusScope>& recovered() const { return registry_->recovered(); }
  bool hostAlive() const;
  // No path or executable is taken from protocol data. The live transport
  // owns admission of this grant and the protected installed vendor image.
  bool start(HostStatusGrant grant, std::wstring profileId,
             std::unique_ptr<AdmittedImage> image, LaunchStatus& status);
  HANDLE input() const { return operation_ ? operation_->input() : nullptr; }
  HANDLE output() const { return operation_ ? operation_->output() : nullptr; }
  HANDLE error() const { return operation_ ? operation_->error() : nullptr; }
  std::string retire(std::string_view frame);
  void disconnect();

 private:
  RegisteredStatusBroker(std::unique_ptr<StatusJournal> registry, HANDLE host, std::string peerInstance);
  std::unique_ptr<StatusJournal> registry_;
  HANDLE host_;
  const std::string peerInstance_;
  StatusScopeIdentity identity_{};
  std::unique_ptr<BoundStatusOperation> operation_;
  bool disconnected_ = false;
};
}  // namespace muskeg::windows
