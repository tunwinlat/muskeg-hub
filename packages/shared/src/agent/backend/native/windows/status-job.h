#pragma once

#include <windows.h>
#include <algorithm>

namespace muskeg::windows {
inline bool ConfigureOwnedJob(HANDLE job, bool singleProcess) {
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
  limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
  if (singleProcess) {
    limits.BasicLimitInformation.LimitFlags |= JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
    limits.BasicLimitInformation.ActiveProcessLimit = 1;
  }
  return job && SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof(limits));
}

inline bool AttestSingleStatusProcess(HANDLE job, HANDLE process) {
  PROCESS_MITIGATION_CHILD_PROCESS_POLICY child{};
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
  BOOL member = FALSE;
  constexpr DWORD required = JOB_OBJECT_LIMIT_ACTIVE_PROCESS | JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
  constexpr DWORD forbidden = JOB_OBJECT_LIMIT_BREAKAWAY_OK | JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK;
  return IsProcessInJob(process, job, &member) && member &&
      GetProcessMitigationPolicy(process, ProcessChildProcessPolicy, &child, sizeof(child)) &&
      child.NoChildProcessCreation && !child.AllowSecureProcessCreation &&
      QueryInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof(limits), nullptr) &&
      (limits.BasicLimitInformation.LimitFlags & required) == required &&
      !(limits.BasicLimitInformation.LimitFlags & forbidden) && limits.BasicLimitInformation.ActiveProcessLimit == 1;
}

// Use only with a job and the original held process handle. The status owner
// additionally requires pre-resume attestation, protocol revoke and cleanup.
inline bool WaitForHeldJobDrain(HANDLE job, HANDLE process, ULONGLONG deadline) {
  for (;;) {
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION info{};
    if (QueryInformationJobObject(job, JobObjectBasicAccountingInformation, &info, sizeof(info), nullptr) &&
        !info.ActiveProcesses && (!process || WaitForSingleObject(process, 0) == WAIT_OBJECT_0)) return true;
    const auto now = GetTickCount64();
    if (now >= deadline) return false;
    Sleep(static_cast<DWORD>(std::min<ULONGLONG>(10, deadline - now)));
  }
}
}  // namespace muskeg::windows
