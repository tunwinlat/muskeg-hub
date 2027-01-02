#pragma once

#include "launcher-core.h"
#include "installer-framing.h"
#include "installer-rendezvous.h"
#include "status-journal.h"

namespace muskeg::windows {
class StatusForwarding {
 public:
  virtual ~StatusForwarding() = default;
  // Stop accepting vendor data, cancel blocked I/O and join every borrower.
  virtual void stopAndJoin() noexcept = 0;
};

// The trusted native transport owns one serialized worker and this object.
// It authenticates the host and grant before calling here, and cancels and
// joins all forwarding before retirement, disconnect, or destruction.
class RegisteredStatusBroker {
 public:
  // Consumes the exclusively owned overlapped status server pipe on every
  // return. Independently verifies the admitted host before opening the journal.
  static std::unique_ptr<RegisteredStatusBroker> Open(std::unique_ptr<StatusServerPipe> statusPipe,
      HANDLE admittedHost, std::string peerInstance);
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
  void disconnect();

 private:
  RegisteredStatusBroker(std::unique_ptr<StatusJournal> registry, HANDLE pipe, HANDLE host, std::string peerInstance);
  std::string retire(std::string_view frame);
  std::unique_ptr<StatusJournal> registry_;
  HANDLE control_;
  HANDLE host_;
  const std::string peerInstance_;
  StatusScopeIdentity identity_{};
  std::unique_ptr<BoundStatusOperation> operation_;
  bool disconnected_ = false;
  friend InstallerFrameStatus ServeStatusRetirement(std::unique_ptr<RegisteredStatusBroker>,
      std::unique_ptr<StatusForwarding>, DWORD, HANDLE);
};

// Consumes the broker (and its lock) and all pipe forwarders. The bounded
// control worker owns both until forwarding and any cancelled I/O finish.
InstallerFrameStatus ServeStatusRetirement(std::unique_ptr<RegisteredStatusBroker> broker,
    std::unique_ptr<StatusForwarding> forwarding, DWORD timeoutMs, HANDLE abort);
}  // namespace muskeg::windows
