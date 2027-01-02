/**
 * SessionMenu - Shared menu content for session actions
 *
 * Used by:
 * - SessionList (dropdown via "..." button, context menu via right-click)
 * - ChatPage (title dropdown menu, desktop only — compact mode uses
 *   `CompactSessionMenu` which renders these same actions in a Drawer)
 *
 * Renders menu items via `useMenuComponents()` so the same content works
 * inside DropdownMenu or ContextMenu primitives. Side-effect handlers and
 * optimistic label state come from `useSessionMenuActions`, shared with
 * the compact-mode drawer to keep behaviour in one place.
 */

import * as React from 'react'
import { useTranslation } from "react-i18next"
import {
  Archive,
  ArchiveRestore,
  Lock,
  LockOpen,
  Trash2,
  Pencil,
  Flag,
  FlagOff,
  MailOpen,
  FolderOpen,
  Copy,
  AppWindow,
  Columns2,
  CloudUpload,
  RefreshCw,
  Tag,
  Send,
  FolderKanban,
  BellOff,
} from 'lucide-react'
import { useMenuComponents } from '@/components/ui/menu-context'
import { getStateColor, getStateIcon, type SessionStatusId } from '@/config/session-status-config'
import type { SessionStatus } from '@/config/session-status-config'
import type { LabelConfig } from '@craft-agent/shared/labels'
import { LabelMenuItems, StatusMenuItems, ShareMenuItems } from './SessionMenuParts'
import { getFileManagerName } from '@/lib/platform'
import type { SessionMeta } from '@/atoms/sessions'
import { getSessionStatus, hasUnreadMeta, hasMessagesMeta } from '@/utils/session'
import { MessagingSessionMenuItem } from '@/components/messaging/MessagingSessionMenuItem'
import { SendCraftyHereMenuItem } from '@/components/crafty/SendCraftyHereMenuItem'
import { useSessionMenuActions } from '@/hooks/useSessionMenuActions'
import { usePrivateSessionMove } from '@/hooks/usePrivateSessionMove'
import { canDismissFailedStatus } from '@/lib/failed-status'

import { ProjectMenuItems, type SessionMenuProjectOption } from './ProjectMenuItems'
import { projectMoveLockKey } from './project-move-lock-text'
import type { ProjectMoveLock } from '@/lib/project-move-lock'
export type { SessionMenuProjectOption } from './ProjectMenuItems'

export interface SessionMenuProps {
  /** Session data — display state is derived from this */
  item: SessionMeta
  /** Available todo states */
  sessionStatuses: SessionStatus[]
  /** All available label configs (tree structure) for the labels submenu */
  labels?: LabelConfig[]
  /** Callback when labels are toggled (receives full updated labels array) */
  onLabelsChange?: (labels: string[]) => void
  /** Whether multiple workspaces exist (enables "Send to Workspace" item) */
  hasTransferTargets?: boolean
  /** Workspace projects (omit to hide the submenu) */
  projects?: SessionMenuProjectOption[]
  /** Callback for binding/unbinding the session to a project. `null` = unbind. */
  onSetProjectId?: (projectId: string | null) => void
  /** Set for a project's orchestrator or a session it delegated: it can't be moved (UX P6) */
  projectMoveLock?: ProjectMoveLock | null
  /**
   * The session's title is derived, not its own (an orchestrator in orchestration mode shows
   * "<Project> · Orchestrator"): Rename and Regenerate title are not offered.
   */
  titleLocked?: boolean
  /** Callbacks */
  onRename: () => void
  onFlag: () => void
  onUnflag: () => void
  onArchive: () => void
  onUnarchive: () => void
  onMarkUnread: () => void
  /** Dismiss the failed status; the item shows only while the session is failed and not yet dismissed */
  onDismissFailed?: () => void
  onSessionStatusChange: (state: SessionStatusId) => void
  onOpenInNewWindow: () => void
  onSendToWorkspace?: () => void
  onDelete: () => void
}

/**
 * SessionMenu - Renders the menu items for session actions
 * This is the content only, not wrapped in a DropdownMenu
 */
export function SessionMenu({
  item,
  sessionStatuses,
  labels = [],
  onLabelsChange,
  onRename,
  onFlag,
  onUnflag,
  onArchive,
  onUnarchive,
  onMarkUnread,
  onDismissFailed,
  onSessionStatusChange,
  onOpenInNewWindow,
  onSendToWorkspace,
  onDelete,
  hasTransferTargets,
  projects = [],
  onSetProjectId,
  projectMoveLock,
  titleLocked = false,
}: SessionMenuProps) {
  const { t } = useTranslation()

  const sessionId = item.id
  const isFlagged = item.isFlagged ?? false
  const isArchived = item.isArchived ?? false
  const sharedUrl = item.sharedUrl
  const currentSessionStatus = getSessionStatus(item)
  const _hasMessages = hasMessagesMeta(item)
  const _hasUnread = hasUnreadMeta(item)

  const actions = useSessionMenuActions({ item, onLabelsChange })
  const privateMove = usePrivateSessionMove(item)

  // Get menu components from context (works with both DropdownMenu and ContextMenu)
  const { MenuItem, Separator, Sub, SubTrigger, SubContent } = useMenuComponents()

  return (
    <>
      {/* Share/Shared based on shared state */}
      {/* Sharing is opt-in (#71): Share asks for consent first when it is off */}
      {!sharedUrl ? (
        <MenuItem onClick={actions.share} disabled={actions.shareUnavailable}>
          <CloudUpload className="h-3.5 w-3.5" />
          <span className="flex-1">{t("sessionMenu.share")}</span>
        </MenuItem>
      ) : (
        <Sub>
          <SubTrigger className="pr-2">
            <CloudUpload className="h-3.5 w-3.5" />
            <span className="flex-1">{t("sessionMenu.shared")}</span>
          </SubTrigger>
          <SubContent>
            <ShareMenuItems
              onOpenInBrowser={actions.openSharedInBrowser}
              onCopyLink={actions.copySharedLink}
              onUpdateShare={actions.updateShare}
              onRevokeShare={actions.revokeShare}
              updateShareBlocked={actions.updateShareBlocked}
              menu={{ MenuItem, Separator }}
            />
          </SubContent>
        </Sub>
      )}

      {/* Send to Workspace — visible when at least one other workspace exists */}
      {hasTransferTargets && onSendToWorkspace && (
        <MenuItem onClick={onSendToWorkspace}>
          <Send className="h-3.5 w-3.5" />
          <span className="flex-1">{t("sessionMenu.sendToWorkspace")}</span>
        </MenuItem>
      )}

      {/* Connect to Messaging — pairing code flow */}
      <MessagingSessionMenuItem sessionId={sessionId} />

      {/* Crafty (macOS, when switched on): its questions land in this session */}
      <SendCraftyHereMenuItem sessionId={sessionId} workspaceId={item.workspaceId} isArchived={isArchived} />

      <Separator />

      {/* Status submenu - includes all statuses plus Flag/Unflag at the bottom */}
      <Sub>
        <SubTrigger className="pr-2">
          <span style={{ color: getStateColor(currentSessionStatus, sessionStatuses) ?? 'var(--foreground)' }}>
            {(() => {
              const icon = getStateIcon(currentSessionStatus, sessionStatuses)
              return React.isValidElement(icon)
                ? React.cloneElement(icon as React.ReactElement<{ bare?: boolean }>, { bare: true })
                : icon
            })()}
          </span>
          <span className="flex-1">{t("sessionMenu.status")}</span>
        </SubTrigger>
        <SubContent>
          <StatusMenuItems
            sessionStatuses={sessionStatuses}
            activeStateId={currentSessionStatus}
            onSelect={onSessionStatusChange}
            menu={{ MenuItem }}
          />
        </SubContent>
      </Sub>

      {/* Labels submenu - hierarchical label tree with nested sub-menus and toggle checkmarks */}
      {labels.length > 0 && (
        <Sub>
          <SubTrigger className="pr-2">
            <Tag className="h-3.5 w-3.5" />
            <span className="flex-1">{t("sessionMenu.labels")}</span>
            {actions.appliedLabelIds.size > 0 && (
              <span className="text-[10px] text-muted-foreground tabular-nums -mr-2.5">
                {actions.appliedLabelIds.size}
              </span>
            )}
          </SubTrigger>
          <SubContent>
            <LabelMenuItems
              labels={labels}
              appliedLabelIds={actions.appliedLabelIds}
              onToggle={actions.toggleLabel}
              menu={{ MenuItem, Separator, Sub, SubTrigger, SubContent }}
            />
          </SubContent>
        </Sub>
      )}

      {/* Projects submenu - workspace projects + "No project" to clear binding */}
      {projects.length > 0 && onSetProjectId && projectMoveLock && (
        <MenuItem disabled title={t(projectMoveLockKey(projectMoveLock))}>
          <FolderKanban className="h-3.5 w-3.5" />
          <span className="flex min-w-0 flex-1 flex-col">
            <span>{t("sessionMenu.projects")}</span>
            <span className="text-label-sm text-tertiary">{t(projectMoveLockKey(projectMoveLock))}</span>
          </span>
        </MenuItem>
      )}
      {projects.length > 0 && onSetProjectId && !projectMoveLock && (
        <Sub>
          <SubTrigger className="pr-2">
            <FolderKanban className="h-3.5 w-3.5" />
            <span className="flex-1">{t("sessionMenu.projects")}</span>
          </SubTrigger>
          <SubContent>
            <ProjectMenuItems
              projects={projects}
              activeProjectId={item.projectId ?? null}
              onSelect={onSetProjectId}
              menu={{ MenuItem, Separator }}
            />
          </SubContent>
        </Sub>
      )}

      {/* Flag/Unflag */}
      {!isFlagged ? (
        <MenuItem onClick={onFlag}>
          <Flag className="h-3.5 w-3.5 text-info" />
          <span className="flex-1">{t("sessionMenu.flag")}</span>
        </MenuItem>
      ) : (
        <MenuItem onClick={onUnflag}>
          <FlagOff className="h-3.5 w-3.5" />
          <span className="flex-1">{t("sessionMenu.unflag")}</span>
        </MenuItem>
      )}

      {/* Archive/Unarchive */}
      {!isArchived ? (
        <MenuItem onClick={onArchive}>
          <Archive className="h-3.5 w-3.5" />
          <span className="flex-1">{t("sessionMenu.archive")}</span>
        </MenuItem>
      ) : (
        <MenuItem onClick={onUnarchive}>
          <ArchiveRestore className="h-3.5 w-3.5" />
          <span className="flex-1">{t("sessionMenu.unarchive")}</span>
        </MenuItem>
      )}

      {/* Private: move in (no PIN) or back to the regular list */}
      {privateMove.canMove && (
        <MenuItem onClick={() => void privateMove.move()}>
          {privateMove.isPrivate ? <LockOpen className="h-3.5 w-3.5" /> : <Lock className="h-3.5 w-3.5" />}
          <span className="flex-1">{privateMove.isPrivate ? t("sessionMenu.moveOutOfPrivate", "Move out of Private") : t("sessionMenu.moveToPrivate", "Move to Private")}</span>
        </MenuItem>
      )}
      {privateMove.canMove && privateMove.modesAvailable && <>
        <MenuItem onClick={() => void privateMove.move('standard')}><Lock className="h-3.5 w-3.5" /><span>{t('settings.privacy.moveStandard')}</span></MenuItem>
        <MenuItem disabled={!privateMove.strictAvailable} onClick={() => void privateMove.move('strict')}><Lock className="h-3.5 w-3.5" /><span>{t('settings.privacy.moveStrict')}</span></MenuItem>
      </>}

      {/* Mark as Unread - only show if session has been read */}
      {!_hasUnread && _hasMessages && (
        <MenuItem onClick={onMarkUnread}>
          <MailOpen className="h-3.5 w-3.5" />
          <span className="flex-1">{t("sessionMenu.markAsUnread")}</span>
        </MenuItem>
      )}

      {/* Dismiss failed status: an error can end a turn after the work got done. The error stays in the chat. */}
      {onDismissFailed && canDismissFailedStatus(item) && (
        <MenuItem onClick={onDismissFailed}>
          <BellOff className="h-3.5 w-3.5" />
          <span className="flex-1">{t("sessionMenu.dismissFailed")}</span>
        </MenuItem>
      )}

      <Separator />

      {!titleLocked && (
        <>
          {/* Rename */}
          <MenuItem onClick={onRename}>
            <Pencil className="h-3.5 w-3.5" />
            <span className="flex-1">{t("common.rename")}</span>
          </MenuItem>

          {/* Regenerate Title - AI-generate based on recent messages */}
          <MenuItem onClick={actions.refreshTitle}>
            <RefreshCw className="h-3.5 w-3.5" />
            <span className="flex-1">{t("sessionMenu.regenerateTitle")}</span>
          </MenuItem>

          <Separator />
        </>
      )}

      {/* Open in New Panel */}
      <MenuItem onClick={actions.openInNewPanel}>
        <Columns2 className="h-3.5 w-3.5" />
        <span className="flex-1">{t("sessionMenu.openInNewPanel")}</span>
      </MenuItem>

      {/* Open in New Window */}
      <MenuItem onClick={onOpenInNewWindow}>
        <AppWindow className="h-3.5 w-3.5" />
        <span className="flex-1">{t("sessionMenu.openInNewWindow")}</span>
      </MenuItem>

      {/* Show in file manager */}
      <MenuItem onClick={actions.showInFinder}>
        <FolderOpen className="h-3.5 w-3.5" />
        <span className="flex-1">{t("sessionMenu.showInFileManager", { fileManager: getFileManagerName() })}</span>
      </MenuItem>

      {/* Copy Path */}
      <MenuItem onClick={actions.copyPath}>
        <Copy className="h-3.5 w-3.5" />
        <span className="flex-1">{t("sessionMenu.copyPath")}</span>
      </MenuItem>

      <Separator />

      {/* Delete */}
      <MenuItem onClick={onDelete} variant="destructive">
        <Trash2 className="h-3.5 w-3.5" />
        <span className="flex-1">{t("common.delete")}</span>
      </MenuItem>
    </>
  )
}
