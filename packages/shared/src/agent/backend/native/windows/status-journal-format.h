#pragma once

#include <cstddef>
#include <string_view>

namespace muskeg::windows {
inline constexpr std::string_view kStatusJournalHeader = "MuskegHub status journal 1\n";
inline constexpr size_t kStatusJournalMaxTransitions = 4096;
inline constexpr size_t kStatusJournalMaxHeld = 256;
inline constexpr size_t kStatusJournalMaxRecord = 384;
inline constexpr size_t kStatusJournalMaxBytes =
    kStatusJournalHeader.size() + kStatusJournalMaxTransitions * kStatusJournalMaxRecord;
}  // namespace muskeg::windows
