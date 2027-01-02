#define WIN32_LEAN_AND_MEAN
#include "installer-peer.h"
#include "installer-peer-policy.h"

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

enum class PipeEnd { Server, Client };

bool verifyPeer(HANDLE pipe, HANDLE expectedProcess, PipeEnd localEnd) {
  ULONG peerId = 0;
  ULONG peerSession = 0;
  DWORD flags = 0;
  const DWORD expectedId = GetProcessId(expectedProcess);
  if (!expectedId || expectedId == GetCurrentProcessId() ||
      GetFileType(pipe) != FILE_TYPE_PIPE ||
      !GetNamedPipeInfo(pipe, &flags, nullptr, nullptr, nullptr) ||
      ((flags & PIPE_SERVER_END) != 0) != (localEnd == PipeEnd::Server) ||
      WaitForSingleObject(expectedProcess, 0) != WAIT_TIMEOUT) return false;

  const bool identified = localEnd == PipeEnd::Server
      ? GetNamedPipeClientProcessId(pipe, &peerId) && GetNamedPipeClientSessionId(pipe, &peerSession)
      : GetNamedPipeServerProcessId(pipe, &peerId) && GetNamedPipeServerSessionId(pipe, &peerSession);
  if (!identified || peerId != expectedId || peerSession == 0) return false;

  Token impersonation;
  if (OpenThreadToken(GetCurrentThread(), TOKEN_QUERY, TRUE, &impersonation.handle) ||
      GetLastError() != ERROR_NO_TOKEN) return false;

  Identity local;
  Identity peer;
  if (!queryIdentity(GetCurrentProcess(), local) || !queryIdentity(expectedProcess, peer)) return false;
  const auto& ownerLogon = local.statistics.AuthenticationId;
  const auto& peerLogon = peer.statistics.AuthenticationId;
  return peerSession == local.session && peerSession == peer.session &&
      ownerLogon.HighPart == peerLogon.HighPart && ownerLogon.LowPart == peerLogon.LowPart &&
      EqualSid(local.sid(), peer.sid()) && WaitForSingleObject(expectedProcess, 0) == WAIT_TIMEOUT;
}


uint64_t luidValue(const LUID& id) {
  return (static_cast<uint64_t>(static_cast<uint32_t>(id.HighPart)) << 32) | id.LowPart;
}

bool readTokenIdentity(HANDLE token, Identity& identity) {
  DWORD size = 0;
  return GetTokenInformation(token, TokenSessionId, &identity.session, sizeof(identity.session), &size) &&
      GetTokenInformation(token, TokenStatistics, &identity.statistics, sizeof(identity.statistics), &size) &&
      GetTokenInformation(token, TokenUser, identity.user, sizeof(identity.user), &size) &&
      IsValidSid(identity.sid());
}

bool readSplitFacts(HANDLE process, Identity& actual, SplitTokenFacts& facts) {
  Token token;
  DWORD size = 0, appContainer = 0;
  TOKEN_ELEVATION_TYPE elevationType{};
  TOKEN_ELEVATION elevation{};
  TOKEN_LINKED_TOKEN linked{};
  if (!OpenProcessToken(process, TOKEN_QUERY, &token.handle) ||
      !readTokenIdentity(token.handle, actual) ||
      !GetTokenInformation(token.handle, TokenIsAppContainer, &appContainer, sizeof(appContainer), &size) ||
      !GetTokenInformation(token.handle, TokenElevationType, &elevationType, sizeof(elevationType), &size) ||
      !GetTokenInformation(token.handle, TokenElevation, &elevation, sizeof(elevation), &size) ||
      !GetTokenInformation(token.handle, TokenLinkedToken, &linked, sizeof(linked), &size)) return false;
  Token linkedToken;
  linkedToken.handle = linked.LinkedToken;
  Identity other;
  if (!linkedToken.handle || !readTokenIdentity(linkedToken.handle, other)) return false;
  facts.primary = actual.statistics.TokenType == TokenPrimary;
  facts.nonAppContainer = appContainer == 0;
  facts.limited = elevationType == TokenElevationTypeLimited;
  facts.full = elevationType == TokenElevationTypeFull;
  facts.elevated = elevation.TokenIsElevated != 0;
  facts.session = actual.session;
  facts.logon = luidValue(actual.statistics.AuthenticationId);
  facts.linkedLogon = luidValue(other.statistics.AuthenticationId);
  facts.linkedIdentityMatches = other.session == actual.session && EqualSid(other.sid(), actual.sid());
  return true;
}

bool verifySplit(HANDLE pipe, HANDLE expectedLocal, HANDLE expectedPeer, PipeEnd end) {
  ULONG peerId = 0, peerSession = 0;
  DWORD flags = 0;
  const DWORD localId = GetProcessId(expectedLocal), expectedId = GetProcessId(expectedPeer);
  if (!localId || localId != GetCurrentProcessId() || !expectedId || localId == expectedId ||
      WaitForSingleObject(expectedLocal, 0) != WAIT_TIMEOUT ||
      WaitForSingleObject(expectedPeer, 0) != WAIT_TIMEOUT || GetFileType(pipe) != FILE_TYPE_PIPE ||
      !GetNamedPipeInfo(pipe, &flags, nullptr, nullptr, nullptr) ||
      (((flags & PIPE_SERVER_END) != 0) != (end == PipeEnd::Server))) return false;
  const bool identified = end == PipeEnd::Server
      ? GetNamedPipeClientProcessId(pipe, &peerId) && GetNamedPipeClientSessionId(pipe, &peerSession)
      : GetNamedPipeServerProcessId(pipe, &peerId) && GetNamedPipeServerSessionId(pipe, &peerSession);
  if (!identified || peerId != expectedId || !peerSession) return false;
  Token impersonation;
  if (OpenThreadToken(GetCurrentThread(), TOKEN_QUERY, TRUE, &impersonation.handle) ||
      GetLastError() != ERROR_NO_TOKEN) return false;
  Identity local, peer;
  SplitTokenFacts localFacts, peerFacts;
  if (!readSplitFacts(expectedLocal, local, localFacts) || !readSplitFacts(expectedPeer, peer, peerFacts) ||
      peerSession != local.session || peerSession != peer.session) return false;
  const bool sameUser = EqualSid(local.sid(), peer.sid()) != FALSE;
  const bool valid = end == PipeEnd::Server
      ? IsInstallerSplitPair(localFacts, peerFacts, sameUser)
      : IsInstallerSplitPair(peerFacts, localFacts, sameUser);
  return valid && WaitForSingleObject(expectedLocal, 0) == WAIT_TIMEOUT &&
      WaitForSingleObject(expectedPeer, 0) == WAIT_TIMEOUT;
}

}  // namespace

bool VerifyInstallerPipeClient(HANDLE serverPipe, HANDLE expectedClient) {
  return verifyPeer(serverPipe, expectedClient, PipeEnd::Server);
}

bool VerifyInstallerPipeServer(HANDLE clientPipe, HANDLE expectedServer) {
  return verifyPeer(clientPipe, expectedServer, PipeEnd::Client);
}

bool VerifyElevatedInstallerClient(HANDLE serverPipe, HANDLE expectedHost, HANDLE expectedInstaller) {
  return verifySplit(serverPipe, expectedHost, expectedInstaller, PipeEnd::Server);
}
bool VerifyFilteredHostServer(HANDLE clientPipe, HANDLE expectedInstaller, HANDLE expectedHost) {
  return verifySplit(clientPipe, expectedInstaller, expectedHost, PipeEnd::Client);
}

}  // namespace muskeg::windows
