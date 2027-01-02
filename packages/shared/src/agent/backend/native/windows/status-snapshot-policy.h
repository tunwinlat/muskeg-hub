#pragma once
#include <cstdint>
namespace muskeg::windows {
inline constexpr bool admissibleStatusSnapshotSize(std::int64_t size) {
  return size > 0 && size <= 1024 * 1024;
}
}
