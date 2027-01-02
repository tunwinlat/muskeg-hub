#pragma once

#include "launcher-core.h"
#include "installer-framing.h"
#include "installer-rendezvous.h"
#include "status-journal.h"
#include "status-forwarding.h"

namespace muskeg::windows {
// The trusted native transport owns one serialized worker and this object.
// It authenticates the host and one-use grant before calling here.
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
 private:
  RegisteredStatusBroker(std::unique_ptr<StatusJournal> registry, HANDLE pipe, HANDLE host,
      std::string peerInstance, std::wstring pipeNonce);
  bool start(HostStatusGrant grant, std::wstring profileId,
      std::unique_ptr<AdmittedImage> image, std::unique_ptr<StatusServerPipe> dataPipe, LaunchStatus& status, HANDLE abort);
  bool stopForwarding();
  void disconnect();
  std::string retire(std::string_view frame);
  std::unique_ptr<StatusJournal> registry_;
  HANDLE control_;
  HANDLE host_;
  const std::string peerInstance_;
  const std::wstring pipeNonce_;
  StatusScopeIdentity identity_{};
  std::unique_ptr<BoundStatusOperation> operation_;
  std::unique_ptr<StatusForwarding> forwarding_;
  bool disconnected_ = false;
  friend InstallerFrameStatus ServeStatusOperation(std::unique_ptr<RegisteredStatusBroker>,
      HostStatusGrant, std::wstring, std::unique_ptr<AdmittedImage>, std::unique_ptr<StatusServerPipe>, LaunchStatus&, DWORD, HANDLE);
};

// Run on an owned broker worker. Consumes the matched data pipe, authenticated
// grant and admitted image. Holds the journal lock until forwarding, native
// retirement and any outstanding control I/O have finished.
InstallerFrameStatus ServeStatusOperation(std::unique_ptr<RegisteredStatusBroker> broker,
    HostStatusGrant grant, std::wstring profileId, std::unique_ptr<AdmittedImage> image,
    std::unique_ptr<StatusServerPipe> dataPipe, LaunchStatus& launchStatus, DWORD timeoutMs, HANDLE abort);
}  // namespace muskeg::windows
