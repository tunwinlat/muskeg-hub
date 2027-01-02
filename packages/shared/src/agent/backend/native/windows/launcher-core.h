#pragma once

#include "image-admission.h"
#include "status-control.h"
#include <windows.h>
#include <memory>

namespace muskeg::windows {
class PreparedScope;
// Internal fixture-only choice; production callers retain unrestricted tree semantics.
enum class ProcessPolicy { UnrestrictedTree, SingleProcess };
enum class LaunchStatus {
  Started,
  InvalidInput,
  FailedCleanupComplete,
  FailedCleanupIncomplete,
  LpacProofUnavailableCleanupComplete,
  LpacProofUnavailableCleanupIncomplete,
  LpacPolicyMismatchCleanupComplete,
  LpacPolicyMismatchCleanupIncomplete,
  RuntimeRootRefusedCleanupComplete,
  RuntimeRootRefusedCleanupIncomplete,
};

// Internal, unrouted composition. The caller supplies only already-admitted
// ownership; it cannot change the trust policy or choose child handles.
class LaunchedProcess {
 public:
  ~LaunchedProcess();
  LaunchedProcess(const LaunchedProcess&) = delete;
  LaunchedProcess& operator=(const LaunchedProcess&) = delete;

  // Returns true only after the job reports zero active processes, the held
  // primary process signals, and profile deletion succeeds. This does not
  // independently prove that every descendant process handle has signalled.
  // Resumed unrestricted trees remain quarantined. Single-process cleanup
  // requires pre-resume kernel policy attestation and the held leader signal.
  // Abrupt host death has no asynchronous profile recovery.
  bool cancelAndDrain(DWORD timeoutMs);
  bool running() const;
  // Borrowed parent ends, valid only for this object's lifetime.
  HANDLE input() const;
  HANDLE output() const;
  HANDLE error() const;
  // Borrowed admitted scope path, valid for this launched object's lifetime.
  const std::wstring& protocolCwd() const;
  // The owner must stop all pipe users before revocation. Borrowed handles
  // become invalid immediately and must never be duplicated or retained.
  bool revokeProtocol();

 private:
  struct State;
  explicit LaunchedProcess(std::unique_ptr<State> state);
  std::unique_ptr<State> state_;
  friend std::unique_ptr<LaunchedProcess> LaunchPrepared(
      std::unique_ptr<AdmittedImage>, std::unique_ptr<PreparedScope>, LaunchStatus&, ProcessPolicy);
};

// Creates suspended in the job and zero-capability LPAC with a system working
// directory. Checks process identity, access and image-load policy before
// resume. This candidate has no public routing or executable selection.
std::unique_ptr<LaunchedProcess> LaunchPrepared(
    std::unique_ptr<AdmittedImage> image, std::unique_ptr<PreparedScope> scope,
    LaunchStatus& status, ProcessPolicy policy = ProcessPolicy::UnrestrictedTree);

enum class StatusRetirement { Active, Revoked, Drained, Quarantined };

// Reserved trusted broker interface: one admitted image and empty admitted
// scope, one status operation, no caller-supplied command or path. The broker
// serializes access and stops forwarding before revocation. This class does
// not authenticate a parent, expose IPC, or establish installation trust.
class StatusOperation {
 public:
  ~StatusOperation();
  StatusOperation(const StatusOperation&) = delete;
  StatusOperation& operator=(const StatusOperation&) = delete;
  HANDLE input() const;
  HANDLE output() const;
  HANDLE error() const;
  const std::wstring& protocolCwd() const;
  StatusRetirement state() const { return state_; }
  // Revoke first, then invoke drain on a broker-owned worker. Both calls must
  // be serialized; neither a vendor response nor pipe EOF proves drain.
  void revoke();
  StatusRetirement drain();
 private:
  explicit StatusOperation(std::unique_ptr<LaunchedProcess> process);
  std::unique_ptr<LaunchedProcess> process_;
  StatusRetirement state_ = StatusRetirement::Active;
  bool retirementAttempted_ = false;
  friend std::unique_ptr<StatusOperation> StartStatusOperation(
      std::unique_ptr<AdmittedImage>, std::unique_ptr<PreparedScope>, LaunchStatus&);
};

std::unique_ptr<StatusOperation> StartStatusOperation(
    std::unique_ptr<AdmittedImage> image, std::unique_ptr<PreparedScope> scope, LaunchStatus& status);
// Issued by the separately authenticated host after authorizing one status
// operation. Paths are never accepted here; they come from the pinned scope.
struct HostStatusGrant {
  Vendor provider;
  std::wstring workspaceId, launchId;
  std::string attachment, peerInstance;
};
class BoundStatusOperation {
 public:
  ~BoundStatusOperation() = default;
  BoundStatusOperation(const BoundStatusOperation&) = delete;
  BoundStatusOperation& operator=(const BoundStatusOperation&) = delete;
  HANDLE input() const { return operation_->input(); }
  HANDLE output() const { return operation_->output(); }
  HANDLE error() const { return operation_->error(); }
  const std::wstring& protocolCwd() const { return operation_->protocolCwd(); }
  void revoke() { operation_->revoke(); }
  StatusRetirement drain() { return operation_->drain(); }
  StatusRetirement retirement() const { return operation_->state(); }
  // Serialized broker worker only, after pipe forwarders stop.
  std::string handle(std::string_view frame);
 private:
  BoundStatusOperation(std::unique_ptr<StatusOperation> operation, StatusControlBinding binding)
      : operation_(std::move(operation)), handler_(std::move(binding)) {}
  std::unique_ptr<StatusOperation> operation_;
  StatusControlHandler handler_;
  friend std::unique_ptr<BoundStatusOperation> StartBoundStatusOperation(
      const HostStatusGrant&, std::unique_ptr<AdmittedImage>, std::unique_ptr<PreparedScope>, LaunchStatus&);
};
std::unique_ptr<BoundStatusOperation> StartBoundStatusOperation(const HostStatusGrant& grant,
    std::unique_ptr<AdmittedImage> image, std::unique_ptr<PreparedScope> scope, LaunchStatus& status);
}  // namespace muskeg::windows
