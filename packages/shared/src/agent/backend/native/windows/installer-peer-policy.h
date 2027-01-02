#pragma once
#include <cstdint>
namespace muskeg::windows {
// These facts come from token handles, never request data.
struct SplitTokenFacts {
  bool primary = false, nonAppContainer = false, limited = false, full = false;
  bool elevated = false, linkedIdentityMatches = false;
  uint32_t session = 0;
  uint64_t logon = 0, linkedLogon = 0;
};
inline bool IsInstallerSplitPair(const SplitTokenFacts& host, const SplitTokenFacts& helper, bool sameUser) {
  return sameUser && host.primary && helper.primary && host.nonAppContainer &&
      helper.nonAppContainer && host.limited && !host.full && !host.elevated &&
      helper.full && !helper.limited && helper.elevated && host.session != 0 &&
      host.session == helper.session && host.logon != 0 && helper.logon != 0 &&
      host.linkedIdentityMatches && helper.linkedIdentityMatches &&
      host.linkedLogon == helper.logon && helper.linkedLogon == host.logon;
}
}
