#pragma once

#include "vendor-descriptors.h"
#include <windows.h>
#include <memory>
#include <string>
#include <string_view>
#include <vector>

namespace muskeg::windows {

// Active means the verified lease is busy, not that a vendor process exists.
// Quarantined is a point-in-time observation after acquiring the verified lease;
// it permits no action and proves no process-tree exit. Missing or invalid
// receipts, owners or leases are Unknown; an occupied name is never reusable.
enum class ReservationStatus { Active, Quarantined, Unknown };

// Internal candidate; owns a fixed known-folder anchor and its exclusive lock.
// No renderer-provided path and no implicit initialization of registry data.
class StatusRegistryAnchor {
 public:
  ~StatusRegistryAnchor();
  StatusRegistryAnchor(const StatusRegistryAnchor&) = delete;
  StatusRegistryAnchor& operator=(const StatusRegistryAnchor&) = delete;
  bool readSnapshot(std::vector<unsigned char>& bytes) const;
  // The journal handle denies competing opens for this anchor's lifetime.
  // Ordinary startup never creates a missing journal.
  bool openJournal(std::string& bytes);
  bool initializeJournal();
  bool appendJournal(size_t expectedSize, std::string_view record);
#ifdef MUSKEG_STATUS_REGISTRY_FIXTURE
  static std::unique_ptr<StatusRegistryAnchor> OpenFixture(const std::wstring& disposableRoot, bool provision = false);
#endif
 private:
  enum class OpenMode { Legacy, Installed, Provision };
  struct State;
  explicit StatusRegistryAnchor(std::unique_ptr<State> state);
  static std::unique_ptr<StatusRegistryAnchor> OpenKnownFolder(OpenMode mode);
  static std::unique_ptr<StatusRegistryAnchor> OpenAt(HANDLE token, const std::wstring& local, OpenMode mode);
  bool validAnchor() const;
  std::unique_ptr<State> state_;
  friend std::unique_ptr<StatusRegistryAnchor> OpenStatusRegistryAnchor();
  friend std::unique_ptr<StatusRegistryAnchor> OpenInstalledStatusRegistryAnchor();
  friend bool ProvisionFreshStatusRegistry();
};
std::unique_ptr<StatusRegistryAnchor> OpenStatusRegistryAnchor();
std::unique_ptr<StatusRegistryAnchor> OpenInstalledStatusRegistryAnchor();
// Separate trusted provisioning action, only for a previously absent anchor.
bool ProvisionFreshStatusRegistry();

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
