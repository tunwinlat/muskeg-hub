#pragma once

#include "scope-admission.h"
#include <vector>

namespace muskeg::windows {
class RegisteredStatusBroker;

struct StatusScopeIdentity {
  Vendor provider;
  std::wstring workspaceId, profileId, launchId;
};

struct RecoveredStatusScope {
  StatusScopeIdentity identity;
  ReservationStatus observation;
};

// Native, lifetime-owned journal. Open never creates or repairs a file.
// Access is serialized by the native broker worker and the anchor's exclusive lock.
class StatusJournal {
 public:
  static std::unique_ptr<StatusJournal> Open(std::unique_ptr<StatusRegistryAnchor> anchor);
  const std::vector<RecoveredStatusScope>& recovered() const { return recovered_; }

 private:
  enum class Transition { Reserve, Drain };
  struct Entry { StatusScopeIdentity identity; bool held; };
  explicit StatusJournal(std::unique_ptr<StatusRegistryAnchor> anchor) : anchor_(std::move(anchor)) {}
  static std::string encode(Transition transition, const StatusScopeIdentity& identity, size_t sequence);
  bool replay(std::string_view bytes);
  bool apply(Transition transition, const StatusScopeIdentity& identity, bool publish);
  bool reserve(const StatusScopeIdentity& identity) { return apply(Transition::Reserve, identity, true); }
  bool settleDrained(const StatusScopeIdentity& identity) { return apply(Transition::Drain, identity, true); }
  std::unique_ptr<StatusRegistryAnchor> anchor_;
  std::vector<Entry> entries_;
  std::vector<RecoveredStatusScope> recovered_;
  size_t transitions_ = 0;
  size_t held_ = 0;
  size_t bytes_ = 0;
  bool usable_ = true;
  friend class RegisteredStatusBroker;
#ifdef MUSKEG_STATUS_REGISTRY_FIXTURE
  friend struct StatusJournalFixture;
#endif
};
}  // namespace muskeg::windows
