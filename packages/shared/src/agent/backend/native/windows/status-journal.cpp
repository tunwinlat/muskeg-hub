#define WIN32_LEAN_AND_MEAN
#define _WIN32_WINNT 0x0A00
#include "status-journal.h"
#include "status-journal-format.h"
#include <bcrypt.h>
#include <algorithm>
#include <iterator>
#include <sstream>

#pragma comment(lib, "bcrypt.lib")

namespace muskeg::windows {
namespace {
bool Identifier(std::wstring_view value) {
  return !value.empty() && value.size() <= 128 && std::all_of(value.begin(), value.end(), [](wchar_t c) {
    return (c >= L'a' && c <= L'z') || (c >= L'A' && c <= L'Z') ||
        (c >= L'0' && c <= L'9') || c == L'-' || c == L'_';
  });
}

bool LaunchId(std::wstring_view value) {
  return value.size() == 32 && std::all_of(value.begin(), value.end(), [](wchar_t c) {
    return (c >= L'a' && c <= L'f') || (c >= L'0' && c <= L'9');
  });
}

bool SameScope(const StatusScopeIdentity& a, const StatusScopeIdentity& b) {
  return a.provider == b.provider && a.workspaceId == b.workspaceId && a.profileId == b.profileId;
}
}

std::string StatusJournal::encode(Transition transition, const StatusScopeIdentity& identity, size_t sequence) {
  if (!descriptorFor(identity.provider) || !Identifier(identity.workspaceId) ||
      !Identifier(identity.profileId) || !LaunchId(identity.launchId)) return {};
  const auto ascii = [](std::wstring_view value) {
    std::string result;
    result.reserve(value.size());
    for (const auto c : value) result.push_back(static_cast<char>(c));
    return result;
  };
  std::string payload = std::to_string(sequence) + (transition == Transition::Reserve ? " reserve " : " drain ") +
      (identity.provider == Vendor::Muse ? "muse " : "antigravity ") + ascii(identity.workspaceId) + " " +
      ascii(identity.profileId) + " " + ascii(identity.launchId);
  BYTE digest[32]{};
  if (BCryptHash(BCRYPT_SHA256_ALG_HANDLE, nullptr, 0, reinterpret_cast<PUCHAR>(payload.data()),
      static_cast<ULONG>(payload.size()), digest, sizeof(digest)) < 0) return {};
  constexpr char hex[] = "0123456789abcdef";
  payload.push_back(' ');
  for (const auto byte : digest) {
    payload.push_back(hex[byte >> 4]);
    payload.push_back(hex[byte & 15]);
  }
  payload.push_back('\n');
  return payload;
}

std::unique_ptr<StatusJournal> StatusJournal::Open(std::unique_ptr<StatusRegistryAnchor> anchor) {
  std::string bytes;
  if (!anchor || !anchor->openJournal(bytes)) return {};
  auto journal = std::unique_ptr<StatusJournal>(new StatusJournal(std::move(anchor)));
  if (!journal->replay(bytes)) return {};
  for (const auto& entry : journal->entries_) {
    if (!entry.held) continue;
    const auto& identity = entry.identity;
    const auto observation = InspectStatusRecoveryRecord(
        identity.provider, identity.workspaceId, identity.profileId, identity.launchId);
    journal->recovered_.push_back({identity, observation});
  }
  return journal;
}

bool StatusJournal::replay(std::string_view bytes) {
  if (bytes.substr(0, kStatusJournalHeader.size()) != kStatusJournalHeader) return false;
  bytes_ = bytes.size();
  bytes.remove_prefix(kStatusJournalHeader.size());
  while (!bytes.empty()) {
    const auto newline = bytes.find('\n');
    if (newline == std::string_view::npos || newline >= kStatusJournalMaxRecord) return false;
    const auto line = bytes.substr(0, newline + 1);
    std::istringstream stream{std::string(line)};
    std::string sequence, action, provider, workspace, profile, launch, digest;
    if (!(stream >> sequence >> action >> provider >> workspace >> profile >> launch >> digest) ||
        (action != "reserve" && action != "drain") || (provider != "muse" && provider != "antigravity")) return false;
    const Transition transition = action == "reserve" ? Transition::Reserve : Transition::Drain;
    const StatusScopeIdentity identity{provider == "muse" ? Vendor::Muse : Vendor::Antigravity,
        std::wstring(workspace.begin(), workspace.end()), std::wstring(profile.begin(), profile.end()),
        std::wstring(launch.begin(), launch.end())};
    if (encode(transition, identity, transitions_ + 1) != line || !apply(transition, identity, false)) return false;
    bytes.remove_prefix(line.size());
  }
  return true;
}

bool StatusJournal::apply(Transition transition, const StatusScopeIdentity& identity, bool publish) {
  if (!usable_ || transitions_ >= kStatusJournalMaxTransitions) return false;
  const auto existing = std::find_if(entries_.begin(), entries_.end(), [&](const Entry& entry) {
    return entry.identity.launchId == identity.launchId;
  });
  if (transition == Transition::Reserve) {
    if (held_ >= kStatusJournalMaxHeld || transitions_ + held_ + 2 > kStatusJournalMaxTransitions ||
        existing != entries_.end() ||
        std::any_of(entries_.begin(), entries_.end(), [&](const Entry& entry) {
          return entry.held && SameScope(entry.identity, identity);
        })) return false;
  } else if (existing == entries_.end() || !existing->held || !SameScope(existing->identity, identity)) {
    return false;
  }
  if (publish) {
    const auto record = encode(transition, identity, transitions_ + 1);
    if (record.empty()) return false;
    // An ambiguous write closes this owner. Replay accepts complete records and
    // refuses torn tails. It never truncates or guesses at a missing transition.
    usable_ = false;
    if (!anchor_->appendJournal(bytes_, record)) return false;
    bytes_ += record.size();
  }
  if (transition == Transition::Reserve) {
    entries_.push_back({identity, true});
    ++held_;
  } else {
    existing->held = false;
    --held_;
  }
  ++transitions_;
  usable_ = true;
  return true;
}
}  // namespace muskeg::windows
