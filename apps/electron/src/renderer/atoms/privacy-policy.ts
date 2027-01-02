import { atom } from 'jotai'
import type { WorkspacePrivacyPolicy } from '../../shared/privacy-policy'

/** Display-only snapshot; server admission is authoritative. */
export const privacyPolicySnapshotAtom = atom<{ workspaceId: string; attachment: string; policy: WorkspacePrivacyPolicy } | null>(null)
