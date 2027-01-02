#pragma once

#include "vendor-descriptors.h"
#include <windows.h>
#include <memory>
#include <string>
#include <vector>

namespace muskeg::windows {

// Active means the verified lease is busy, not that a vendor process exists.
// Quarantined is a point-in-time observation after acquiring the verified lease;
// it permits no action and proves no process-tree exit. Missing or invalid
// receipts, owners or leases are Unknown; an occupied name is never reusable.
enum class ReservationStatus { Active, Quarantined, Unknown };
// None of these outcomes establishes crash durability or authorizes a launch.
enum class StatusPublication { Rejected, RenameReturnedAndVerified, Uncertain };

// Internal candidate; owns a fixed known-folder anchor and its exclusive lock.
// No renderer-provided path and no implicit initialization of registry data.
class StatusRegistryAnchor {
 public:
  ~StatusRegistryAnchor();
  StatusRegistryAnchor(const StatusRegistryAnchor&) = delete;
  StatusRegistryAnchor& operator=(const StatusRegistryAnchor&) = delete;
  bool readSnapshot(std::vector<unsigned char>& bytes) const;
  // Trusted serialized host only. Both byte sequences must already be fully
  // schema-validated. Never used as TrustedStatusStore.commit.
  StatusPublication attemptSnapshotReplacement(const std::vector<unsigned char>& expected,
                                               const std::vector<unsigned char>& replacement);
 private:
  struct State;
  explicit StatusRegistryAnchor(std::unique_ptr<State> state);
  std::unique_ptr<State> state_;
  friend std::unique_ptr<StatusRegistryAnchor> OpenStatusRegistryAnchor();
};
std::unique_ptr<StatusRegistryAnchor> OpenStatusRegistryAnchor();

class PreparedScope {
 public:
  ~PreparedScope();
  const std::wstring& workspace() const;
  const std::wstring& providerProfile() const;
  const std::wstring& callerLocalAppData() const;
  const std::wstring& workspaceId() const;
  const std::wstring& launchId() const;
  PSID packageSid() const;
  PSID userSid() const;
  // Fixed private file beneath this pinned scope. This is an unrouted,
  // bounded read; the caller must validate the complete snapshot format.
  bool readPrivateStatusSnapshot(std::vector<unsigned char>& bytes) const;

  // Call once launch is abandoned or the job and its processes have drained.
  // Reports profile cleanup failure. The scope directories remain quarantined.
  bool deleteProfileAfterDrain();

 private:
  struct State;
  explicit PreparedScope(std::unique_ptr<State> state);
  std::unique_ptr<State> state_;
  friend std::unique_ptr<PreparedScope> AdmitPreparedScope(
      const std::wstring&, const std::wstring&);
};

// The host supplies its previously authorized workspace and launch ID.
// Reads the broker's on-disk receipt. This never authorizes mutation or reuse.
ReservationStatus InspectPreparedScope(const std::wstring& workspaceId,
                                       const std::wstring& launchId);

// The authenticated host selects the registry record. Inspection verifies the
// existing workspace/launch receipt only; it does not authenticate the
// provider or profile mapping and never establishes retirement.
ReservationStatus InspectStatusRecoveryRecord(Vendor provider, const std::wstring& workspaceId,
                                              const std::wstring& profileId, const std::wstring& launchId);

// The trusted host assigns the workspace and a fresh random launch ID
// (32 lowercase hex digits). Admission commits a receipt before launch.
std::unique_ptr<PreparedScope> AdmitPreparedScope(const std::wstring& workspaceId,
                                                  const std::wstring& launchId);

}  // namespace muskeg::windows
