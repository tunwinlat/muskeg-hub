import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Info_Section } from '@/components/info/Info_Section'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'

import type { ProjectLinkState as ProjectLinksState } from '@craft-agent/shared/projects/types'
export type { ProjectLinksState }
type ErrorKind = 'busy' | 'unavailable' | 'invalid' | 'unknown'
export type LinksApi = {
  getProjectLinks?: (workspaceId: string, projectId: string) => Promise<ProjectLinksState>
  setProjectLink?: (workspaceId: string, projectId: string, otherProjectId: string, linked: boolean) => Promise<ProjectLinksState>
}

export function linkErrorKind(error: unknown): ErrorKind {
  const code = typeof error === 'object' && error !== null && 'code' in error ? (error as { code: unknown }).code : undefined
  if (code === 'PROJECT_LINK_BUSY') return 'busy'
  if (code === 'PROJECT_LINK_UNAVAILABLE' || code === 'CHANNEL_NOT_FOUND') return 'unavailable'
  if (code === 'PROJECT_LINK_INVALID') return 'invalid'
  return 'unknown'
}

interface ProjectLinksSectionProps {
  workspaceId: string
  projectId: string
  api: LinksApi
}

export function ProjectLinksSection(props: ProjectLinksSectionProps) {
  return <ProjectLinksSettings key={JSON.stringify([props.workspaceId, props.projectId])} {...props} />
}

function ProjectLinksSettings({ workspaceId, projectId, api }: ProjectLinksSectionProps) {
  const { t } = useTranslation()
  const [state, setState] = React.useState<ProjectLinksState | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState<ErrorKind | null>(null)
  const [pending, setPending] = React.useState<string | null>(null)
  const [confirmation, setConfirmation] = React.useState<{ projectId: string; label: string } | null>(null)
  const trigger = React.useRef<HTMLButtonElement | null>(null)
  const section = React.useRef<HTMLDivElement>(null)
  const generation = React.useRef(0)
  const busy = React.useRef(false)
  const mounted = React.useRef(false)
  const refresh = React.useCallback(async (preserveError = false) => {
    const id = ++generation.current
    setLoading(true)
    if (!preserveError) setError(null)
    if (!api.getProjectLinks || !api.setProjectLink) {
      setState(null)
      setError('unavailable')
      setLoading(false)
      return
    }
    try {
      const result = await api.getProjectLinks(workspaceId, projectId)
      if (result.projectId !== projectId) throw new Error('incorrect project')
      if (id === generation.current) setState(result)
    } catch (e) {
      if (id === generation.current) {
        setState(null)
        if (!preserveError) setError(linkErrorKind(e))
      }
    } finally {
      if (id === generation.current) setLoading(false)
    }
  }, [api, workspaceId, projectId])
  React.useEffect(() => {
    mounted.current = true
    setState(null)
    setConfirmation(null)
    void refresh()
    return () => {
      mounted.current = false
      generation.current++
    }
  }, [refresh])
  const change = async (otherProjectId: string, linked: boolean) => {
    const peer = state?.projects.find(project => project.projectId === otherProjectId)
    if (!api.setProjectLink || busy.current || loading || !state?.canManage || !peer?.canManage) return
    busy.current = true
    setPending(otherProjectId)
    setError(null)
    const request = ++generation.current
    try {
      const result = await api.setProjectLink(workspaceId, projectId, otherProjectId, linked)
      if (result.projectId !== projectId) throw new Error('incorrect project')
      if (request === generation.current) setState(result)
    } catch (e) {
      if (request === generation.current) {
        setError(linkErrorKind(e))
        await refresh(true)
      }
    } finally {
      busy.current = false
      if (mounted.current) setPending(null)
    }
  }

  const nameCounts = new Map<string, number>()
  for (const peer of state?.projects ?? []) {
    nameCounts.set(peer.name, (nameCounts.get(peer.name) ?? 0) + 1)
  }

  return (
    <Info_Section title={t('projectLinks.title')} description={t('projectLinks.description')} actions={
      <Button variant="secondary" size="md" disabled={loading || pending !== null} onClick={() => void refresh()}>{t('projectLinks.refresh')}</Button>
    }>
      <div ref={section} tabIndex={-1} className="space-y-3 px-3.5 py-3" aria-busy={loading || pending !== null}>
        {loading && <p role="status" className="text-label text-tertiary">{t('projectLinks.loading')}</p>}
        {error && <div role="alert" className="text-label text-destructive">{t(`projectLinks.error.${error}`)} <button type="button" className="underline" disabled={loading || pending !== null} onClick={() => void refresh()}>{t('projectLinks.retry')}</button></div>}
        {state && <>
          {!state.canManage && <p className="text-label text-tertiary">{t('projectLinks.unavailable')}</p>}
          {state.projects.length === 0 && <p className="text-label text-tertiary">{t('projectLinks.empty')}</p>}
          <ul className="divide-y divide-separator">
            {state.projects.map(peer => {
              const duplicate = (nameCounts.get(peer.name) ?? 0) > 1
              const label = duplicate ? `${peer.name} (${peer.projectId})` : peer.name
              return (
                <li key={peer.projectId} className="flex flex-wrap items-center gap-2 py-2">
                  <span className="min-w-0 flex-1 break-words text-label">
                    {peer.name}
                    {duplicate && <span className="block text-label-sm text-tertiary">{peer.projectId}</span>}
                  </span>
                  <span className="text-label-sm text-tertiary">{t(peer.linked ? 'projectLinks.linked' : 'projectLinks.notLinked')}</span>
                  {!peer.canManage && <span className="text-label-sm text-tertiary">{t('projectLinks.unavailable')}</span>}
                  <Button
                    variant="secondary"
                    size="md"
                    disabled={loading || pending !== null || !state.canManage || !peer.canManage}
                    aria-label={t(peer.linked ? 'projectLinks.unlinkNamed' : 'projectLinks.linkNamed', { name: label })}
                    onClick={event => {
                      if (peer.linked) {
                        void change(peer.projectId, false)
                      } else {
                        trigger.current = event.currentTarget
                        setConfirmation({ projectId: peer.projectId, label })
                      }
                    }}
                  >
                    {pending === peer.projectId ? t('projectLinks.pending') : t(peer.linked ? 'projectLinks.unlink' : 'projectLinks.link')}
                  </Button>
                </li>
              )
            })}
          </ul>
        </>}
      </div>
      <Dialog open={confirmation !== null} onOpenChange={open => { if (!open) setConfirmation(null) }}>
        <DialogContent
          showCloseButton={false}
          onCloseAutoFocus={event => {
            event.preventDefault()
            const button = trigger.current
            if (button?.isConnected && !button.disabled) button.focus()
            else section.current?.focus()
            trigger.current = null
          }}
        >
          <DialogHeader>
            <DialogTitle>{t('projectLinks.title')}</DialogTitle>
            <DialogDescription>{t('projectLinks.confirm', { name: confirmation?.label ?? '' })}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose asChild><Button variant="secondary">{t('common.cancel')}</Button></DialogClose>
            <Button onClick={() => {
              if (!confirmation) return
              setConfirmation(null)
              void change(confirmation.projectId, true)
            }}>
              {t('projectLinks.link')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Info_Section>
  )
}
