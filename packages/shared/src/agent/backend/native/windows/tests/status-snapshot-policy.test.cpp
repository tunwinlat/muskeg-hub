#include "../status-snapshot-policy.h"
using muskeg::windows::admissibleStatusSnapshotSize;
static_assert(!admissibleStatusSnapshotSize(-1));
static_assert(!admissibleStatusSnapshotSize(0));
static_assert(admissibleStatusSnapshotSize(1));
static_assert(admissibleStatusSnapshotSize(1024 * 1024));
static_assert(!admissibleStatusSnapshotSize(1024 * 1024 + 1));
int main() {}
