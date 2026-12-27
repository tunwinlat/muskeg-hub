#pragma once

#include <windows.h>
#include <memory>
#include <string>
#include <utility>

namespace muskeg::windows {

class PreparedScope;

// Active means the verified lease is busy, not that a vendor process exists.
// Quarantined is a point-in-time observation after acquiring the verified lease;
// it permits no action and proves no process-tree exit. Missing or invalid
// receipts, owners or leases are Unknown; an occupied name is never reusable.
enum class ReservationStatus { Active, Quarantined, Unknown };

// Trusted host retains this value outside the provider; it is not a path or a
// cleanup capability. No persistence or untrusted deserialization is provided.
class ReservationReceipt {
 public:
  ReservationReceipt() = default;
 private:
  std::wstring id_;
  std::wstring owner_;
  FILE_ID_INFO directory_{};
  FILE_ID_INFO lease_{};
  friend class PreparedScope;
  friend struct ScopeReceiptTestAccess;
  friend std::unique_ptr<PreparedScope> AdmitPreparedScope(const std::wstring&);
  friend ReservationStatus InspectPreparedScope(const ReservationReceipt&);
};

#ifdef MUSKEG_SCOPE_RECEIPT_TEST_ACCESS
// Compile every fixture TU with this flag. Test transport only: never expose
// this record to a session, provider, or production IPC endpoint.
struct ScopeReceiptTestRecord {
  wchar_t id[33]{};
  wchar_t owner[185]{};
  FILE_ID_INFO directory{};
  FILE_ID_INFO lease{};
};
struct ScopeReceiptTestAccess {
  static bool Export(const ReservationReceipt& receipt, ScopeReceiptTestRecord& record) {
    if (receipt.id_.size() != 32 || receipt.owner_.empty() || receipt.owner_.size() >= 185) return false;
    record = {};
    receipt.id_.copy(record.id, 32);
    receipt.owner_.copy(record.owner, receipt.owner_.size());
    record.directory = receipt.directory_;
    record.lease = receipt.lease_;
    return true;
  }
  static bool Import(const ScopeReceiptTestRecord& record, ReservationReceipt& receipt) {
    if (record.id[32] != L'\0' || record.owner[184] != L'\0') return false;
    size_t length = 0;
    while (length < 184 && record.owner[length]) ++length;
    if (!length) return false;
    for (size_t i = 0; i < 32; ++i) {
      const wchar_t c = record.id[i];
      if (!((c >= L'0' && c <= L'9') || (c >= L'a' && c <= L'f'))) return false;
    }
    ReservationReceipt value;
    value.id_.assign(record.id, 32);
    value.owner_.assign(record.owner, length);
    value.directory_ = record.directory;
    value.lease_ = record.lease;
    receipt = std::move(value);
    return true;
  }
};
#endif

class PreparedScope {
 public:
  ~PreparedScope();
  const std::wstring& workspace() const;
  const std::wstring& providerProfile() const;
  const std::wstring& callerLocalAppData() const;
  PSID packageSid() const;
  PSID userSid() const;
  ReservationReceipt reservation() const;

  // Call once launch is abandoned or the job and its processes have drained.
  // Reports profile cleanup failure. The scope directories remain quarantined.
  bool deleteProfileAfterDrain();

 private:
  struct State;
  explicit PreparedScope(std::unique_ptr<State> state);
  std::unique_ptr<State> state_;
  friend std::unique_ptr<PreparedScope> AdmitPreparedScope(const std::wstring&);
};

// Inspection is a point-in-time observation, not proof that a process tree
// exited and never permission to delete, modify, or reuse a reservation.
ReservationStatus InspectPreparedScope(const ReservationReceipt& receipt);

// The trusted host generates a fresh random ID (32 lowercase hex digits).
// Never accept an ID or filesystem path directly from a session or provider.
std::unique_ptr<PreparedScope> AdmitPreparedScope(const std::wstring& id);

}  // namespace muskeg::windows
