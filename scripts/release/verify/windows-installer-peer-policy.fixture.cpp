#include "installer-peer-policy.h"
#include <cassert>
using muskeg::windows::IsInstallerSplitPair;
using muskeg::windows::SplitTokenFacts;
int main() {
  SplitTokenFacts host, helper;
  host.primary = host.nonAppContainer = host.limited = host.linkedIdentityMatches = true;
  host.session = 7; host.logon = 11; host.linkedLogon = 12;
  helper.primary = helper.nonAppContainer = helper.full = helper.elevated = helper.linkedIdentityMatches = true;
  helper.session = 7; helper.logon = 12; helper.linkedLogon = 11;
  assert(IsInstallerSplitPair(host, helper, true));
  assert(!IsInstallerSplitPair(helper, host, true));
  assert(!IsInstallerSplitPair(host, helper, false));
  auto bad = host; bad.primary = false; assert(!IsInstallerSplitPair(bad, helper, true));
  bad = host; bad.nonAppContainer = false; assert(!IsInstallerSplitPair(bad, helper, true));
  bad = host; bad.limited = false; assert(!IsInstallerSplitPair(bad, helper, true));
  bad = host; bad.full = true; assert(!IsInstallerSplitPair(bad, helper, true));
  bad = host; bad.elevated = true; assert(!IsInstallerSplitPair(bad, helper, true));
  bad = host; bad.session = 0; assert(!IsInstallerSplitPair(bad, helper, true));
  bad = host; bad.session = 8; assert(!IsInstallerSplitPair(bad, helper, true));
  bad = host; bad.logon = 0; assert(!IsInstallerSplitPair(bad, helper, true));
  bad = host; bad.linkedLogon = 13; assert(!IsInstallerSplitPair(bad, helper, true));
  bad = host; bad.linkedIdentityMatches = false; assert(!IsInstallerSplitPair(bad, helper, true));
  bad = helper; bad.primary = false; assert(!IsInstallerSplitPair(host, bad, true));
  bad = helper; bad.nonAppContainer = false; assert(!IsInstallerSplitPair(host, bad, true));
  bad = helper; bad.full = false; assert(!IsInstallerSplitPair(host, bad, true));
  bad = helper; bad.limited = true; assert(!IsInstallerSplitPair(host, bad, true));
  bad = helper; bad.elevated = false; assert(!IsInstallerSplitPair(host, bad, true));
  bad = helper; bad.logon = 0; assert(!IsInstallerSplitPair(host, bad, true));
  bad = helper; bad.linkedLogon = 13; assert(!IsInstallerSplitPair(host, bad, true));
  bad = helper; bad.linkedIdentityMatches = false; assert(!IsInstallerSplitPair(host, bad, true));
  assert(!IsInstallerSplitPair({}, {}, true));
}
