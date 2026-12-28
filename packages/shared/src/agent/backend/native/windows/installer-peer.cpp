#define WIN32_LEAN_AND_MEAN
#include "installer-peer.h"

namespace muskeg::windows {
namespace {

struct Token {
  HANDLE handle = nullptr;
  ~Token() { if (handle) CloseHandle(handle); }
};

struct Identity {
  DWORD session = 0;
  TOKEN_STATISTICS statistics{};
  alignas(TOKEN_USER) BYTE user[sizeof(TOKEN_USER) + SECURITY_MAX_SID_SIZE]{};
  PSID sid() { return reinterpret_cast<TOKEN_USER*>(user)->User.Sid; }
};

bool queryIdentity(HANDLE process, Identity& identity) {
  Token token;
  DWORD size = 0;
  return OpenProcessToken(process, TOKEN_QUERY, &token.handle) &&
      GetTokenInformation(token.handle, TokenSessionId, &identity.session, sizeof(identity.session), &size) &&
      GetTokenInformation(token.handle, TokenStatistics, &identity.statistics, sizeof(identity.statistics), &size) &&
      GetTokenInformation(token.handle, TokenUser, identity.user, sizeof(identity.user), &size) &&
      IsValidSid(identity.sid());
}

}  // namespace

bool VerifyInstallerPipePeer(HANDLE pipe, HANDLE expectedProcess) {
  ULONG clientId = 0;
  ULONG clientSession = 0;
  DWORD flags = 0;
  const DWORD expectedId = GetProcessId(expectedProcess);
  if (!expectedId || expectedId == GetCurrentProcessId() ||
      GetFileType(pipe) != FILE_TYPE_PIPE ||
      !GetNamedPipeInfo(pipe, &flags, nullptr, nullptr, nullptr) || !(flags & PIPE_SERVER_END) ||
      !GetNamedPipeClientProcessId(pipe, &clientId) || clientId != expectedId ||
      !GetNamedPipeClientSessionId(pipe, &clientSession) || clientSession == 0 ||
      WaitForSingleObject(expectedProcess, 0) != WAIT_TIMEOUT) return false;

  Identity local;
  Identity peer;
  if (!queryIdentity(GetCurrentProcess(), local) || !queryIdentity(expectedProcess, peer)) return false;
  const auto& ownerLogon = local.statistics.AuthenticationId;
  const auto& peerLogon = peer.statistics.AuthenticationId;
  return clientSession == local.session && clientSession == peer.session &&
      ownerLogon.HighPart == peerLogon.HighPart && ownerLogon.LowPart == peerLogon.LowPart &&
      EqualSid(local.sid(), peer.sid()) && WaitForSingleObject(expectedProcess, 0) == WAIT_TIMEOUT;
}

}  // namespace muskeg::windows
