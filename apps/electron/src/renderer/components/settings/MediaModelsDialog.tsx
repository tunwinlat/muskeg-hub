import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { ChevronDown, ChevronRight, Download, Plus, X } from 'lucide-react'
import { toast } from 'sonner'
import { Spinner } from '@craft-agent/ui'
import {
  DEFAULT_MEDIA_PATHS, MEDIA_ROLES,
  type MediaApiConfig, type MediaApiPaths, type MediaApiStyle, type MediaModelDefinition, type MediaRole,
} from '@craft-agent/shared/media/types'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { useRegisterModal } from '@/context/ModalContext'
import { cn } from '@/lib/utils'
import { mediaRoleLabel } from '@/lib/media-role-label'
import { discoverMedia, saveMediaSettings, shouldReseed, type SeedKey } from './media-dialog-logic'

interface MediaConnection {
  slug: string
  name: string
  baseUrl?: string
  mediaModels?: MediaModelDefinition[]
  mediaApi?: MediaApiConfig
}

interface MediaModelsDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  connection: MediaConnection | null
  isDefaultMedia: boolean
  onSaved: () => void
}

const PATH_KEYS = ['imageGeneration', 'imageEdit', 'videoCreate', 'videoRetrieve'] as const satisfies ReadonlyArray<keyof MediaApiPaths>

function guessStyle(baseUrl?: string): MediaApiStyle {
  try { return baseUrl && /(^|\.)venice\.ai$/i.test(new URL(baseUrl).hostname) ? 'venice' : 'openai' } catch { return 'openai' }
}

const key = (m: MediaModelDefinition) => `${m.role}\u0000${m.id}`

/**
 * A connection's image/video models, each with what it does (generation, edit, text→video,
 * image→video), and the media API style. Chat models are unaffected.
 */
export function MediaModelsDialog({ open, onOpenChange, connection, isDefaultMedia, onSaved }: MediaModelsDialogProps) {
  const { t } = useTranslation()
  useRegisterModal(open, () => onOpenChange(false))
  const [selectPortal, setSelectPortal] = useState<HTMLDivElement | null>(null)
  const [style, setStyle] = useState<MediaApiStyle>('openai')
  const [paths, setPaths] = useState<MediaApiPaths>({})
  const [showPaths, setShowPaths] = useState(false)
  const [models, setModels] = useState<MediaModelDefinition[]>([])
  const [discovered, setDiscovered] = useState<MediaModelDefinition[] | null>(null)
  const [discovering, setDiscovering] = useState(false)
  const [filter, setFilter] = useState('')
  const [manualId, setManualId] = useState('')
  const [manualRole, setManualRole] = useState<MediaRole>('image')
  const [defaultMedia, setDefaultMedia] = useState(false)
  const [saving, setSaving] = useState(false)

  // Seed only when the dialog opens or switches connection. Background connection refreshes hand in
  // a new `connection` object; reading it through a ref keeps them from wiping unsaved edits.
  const latest = useRef({ connection, isDefaultMedia })
  latest.current = { connection, isDefaultMedia }
  const seeded = useRef<SeedKey | null>(null)
  const slug = connection?.slug ?? null
  useEffect(() => {
    const next = { open, slug }
    const reseed = shouldReseed(seeded.current, next)
    seeded.current = next
    const { connection: conn, isDefaultMedia: wasDefault } = latest.current
    if (!reseed || !conn) return
    setStyle(conn.mediaApi?.style ?? guessStyle(conn.baseUrl))
    setPaths(conn.mediaApi?.paths ?? {})
    setShowPaths(!!conn.mediaApi?.paths && Object.values(conn.mediaApi.paths).some(Boolean))
    setModels(conn.mediaModels ?? [])
    setDiscovered(null)
    setFilter('')
    setManualId('')
    setDefaultMedia(wasDefault)
  }, [open, slug])

  const selected = useMemo(() => new Set(models.map(key)), [models])

  const toggle = (model: MediaModelDefinition) => {
    setModels(prev => selected.has(key(model)) ? prev.filter(m => key(m) !== key(model)) : [...prev, model])
  }

  const discover = async () => {
    if (!connection) return
    setDiscovering(true)
    try {
      const result = await discoverMedia(window.electronAPI, connection.slug, { style, ...(hasPaths(paths) && { paths }) })
      if (!result.ok) {
        toast.error(t('media.dialog.fetchFailed'), { description: result.error || undefined })
        return
      }
      setDiscovered(result.models)
      if (result.models.length === 0) {
        toast.info(t('media.dialog.noneReported'), { description: t('media.dialog.noneReportedHint') })
      }
    } finally {
      setDiscovering(false)
    }
  }

  const addManual = () => {
    const id = manualId.trim()
    if (!id) return
    const model = { id, role: manualRole }
    if (!selected.has(key(model))) setModels(prev => [...prev, model])
    setManualId('')
  }

  const save = async () => {
    if (!connection) return
    setSaving(true)
    try {
      const mediaApi: MediaApiConfig = { style, ...(hasPaths(paths) && { paths: cleanPaths(paths) }) }
      const result = await saveMediaSettings(
        window.electronAPI, connection.slug, { mediaModels: models, mediaApi },
        { want: defaultMedia, was: isDefaultMedia },
      )
      if (!result.ok) {
        // The models are stored even when only the default-provider switch failed: refresh the list, keep the dialog open.
        if (result.stage === 'default') onSaved()
        toast.error(
          t(result.stage === 'default' ? 'media.dialog.defaultFailed' : 'media.dialog.saveFailed'),
          { description: result.error || undefined },
        )
        return
      }
      toast.success(t('media.dialog.saved'))
      onSaved()
      onOpenChange(false)
    } finally {
      setSaving(false)
    }
  }

  const query = filter.trim().toLowerCase()
  const visibleDiscovered = (discovered ?? []).filter(m => !query || m.id.toLowerCase().includes(query) || m.name?.toLowerCase().includes(query))

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[640px] max-h-[85vh] overflow-y-auto" onOpenAutoFocus={(e) => e.preventDefault()}>
        <DialogHeader>
          <DialogTitle>{t('media.dialog.title', { name: connection?.name ?? '' })}</DialogTitle>
          <DialogDescription>{t('media.dialog.description')}</DialogDescription>
        </DialogHeader>
        <div ref={setSelectPortal} />

        <div className="flex flex-col gap-5 text-label">
          {/* API style */}
          <section className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="font-medium">{t('media.dialog.apiStyle')}</div>
                <div className="text-tertiary">{t('media.dialog.apiStyleHint')}</div>
              </div>
              <Select value={style} onValueChange={(v) => setStyle(v as MediaApiStyle)}>
                <SelectTrigger className="w-[180px]"><SelectValue /></SelectTrigger>
                <SelectContent container={selectPortal}>
                  <SelectItem value="venice">Venice</SelectItem>
                  <SelectItem value="openai">{t('media.dialog.styleOpenai')}</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <button type="button" className="flex items-center gap-1 self-start text-secondary hover:text-foreground" onClick={() => setShowPaths(v => !v)}>
              {showPaths ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
              {t('media.dialog.endpointPaths')}
            </button>
            {showPaths && (
              <div className="grid grid-cols-[auto_1fr] items-center gap-x-3 gap-y-2 pl-5">
                {PATH_KEYS.map(k => (
                  <PathRow key={k} label={pathLabel(t, k)} value={paths[k] ?? ''} placeholder={DEFAULT_MEDIA_PATHS[style][k]}
                    onChange={(v) => setPaths(prev => ({ ...prev, [k]: v }))} />
                ))}
              </div>
            )}
          </section>

          {/* Current models */}
          <section className="flex flex-col gap-2">
            <div className="flex items-center justify-between gap-3">
              <div className="font-medium">{t('media.dialog.models', { count: models.length })}</div>
              <Button variant="secondary" size="sm" onClick={discover} disabled={discovering || !connection?.baseUrl}>
                {discovering ? <Spinner className="size-3.5" /> : <Download className="size-3.5" />}
                {t('media.dialog.fetch')}
              </Button>
            </div>
            {models.length === 0 && <div className="text-tertiary">{t('media.dialog.empty')}</div>}
            {MEDIA_ROLES.map(role => {
              const inRole = models.filter(m => m.role === role)
              if (inRole.length === 0) return null
              return (
                <div key={role} className="flex flex-col gap-1">
                  <div className="text-tertiary">{mediaRoleLabel(t, role)}</div>
                  <div className="flex flex-wrap gap-1.5">
                    {inRole.map(m => (
                      <span key={key(m)} className="inline-flex items-center gap-1 rounded-full bg-fill-hover py-0.5 pl-2.5 pr-1">
                        <span className="font-mono text-[12px]">{m.id}</span>
                        <button type="button" aria-label={t('media.dialog.removeModel', { id: m.id })} className="rounded-full p-0.5 hover:bg-fill-pressed" onClick={() => toggle(m)}>
                          <X className="size-3" />
                        </button>
                      </span>
                    ))}
                  </div>
                </div>
              )
            })}
            <div className="flex items-center gap-2 pt-1">
              <Input value={manualId} onChange={(e) => setManualId(e.target.value)} placeholder={t('media.dialog.modelIdPlaceholder')}
                onKeyDown={(e) => { if (e.key === 'Enter') addManual() }} className="flex-1" />
              <Select value={manualRole} onValueChange={(v) => setManualRole(v as MediaRole)}>
                <SelectTrigger className="w-[170px]"><SelectValue /></SelectTrigger>
                <SelectContent container={selectPortal}>
                  {MEDIA_ROLES.map(r => <SelectItem key={r} value={r}>{mediaRoleLabel(t, r)}</SelectItem>)}
                </SelectContent>
              </Select>
              <Button variant="secondary" size="sm" onClick={addManual} disabled={!manualId.trim()}>
                <Plus className="size-3.5" /> {t('media.dialog.add')}
              </Button>
            </div>
          </section>

          {/* Discovered models */}
          {discovered && discovered.length > 0 && (
            <section className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-3">
                <div className="font-medium">{t('media.dialog.fromProvider', { count: discovered.length })}</div>
                <Input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder={t('media.dialog.filter')} className="w-[200px]" />
              </div>
              <div className="flex max-h-[260px] flex-col gap-3 overflow-y-auto rounded-md border border-border p-2">
                {MEDIA_ROLES.map(role => {
                  const inRole = visibleDiscovered.filter(m => m.role === role)
                  if (inRole.length === 0) return null
                  return (
                    <div key={role} className="flex flex-col gap-1">
                      <div className="text-tertiary">{mediaRoleLabel(t, role)}</div>
                      <div className="flex flex-wrap gap-1.5">
                        {inRole.map(m => (
                          <button key={key(m)} type="button" title={m.name ?? m.id} onClick={() => toggle(m)}
                            className={cn('rounded-full px-2.5 py-0.5 font-mono text-[12px] ring-1 ring-inset',
                              selected.has(key(m)) ? 'bg-accent-tint text-accent ring-accent/40' : 'ring-border hover:bg-fill-hover')}>
                            {m.id}
                          </button>
                        ))}
                      </div>
                    </div>
                  )
                })}
              </div>
            </section>
          )}

          {/* Default media provider */}
          <section className="flex items-center justify-between gap-3">
            <div>
              <div className="font-medium">{t('media.dialog.defaultProvider')}</div>
              <div className="text-tertiary">{t('media.dialog.defaultProviderHint')}</div>
            </div>
            <Switch checked={defaultMedia} onCheckedChange={setDefaultMedia} aria-label={t('media.dialog.defaultProvider')} />
          </section>
        </div>

        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>{t('common.cancel')}</Button>
          <Button variant="primary" onClick={save} disabled={saving}>{saving ? t('common.saving') : t('common.save')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function pathLabel(t: TFunction, key: keyof MediaApiPaths): string {
  switch (key) {
    case 'imageGeneration': return t('media.dialog.path.imageGeneration')
    case 'imageEdit': return t('media.dialog.path.imageEdit')
    case 'videoCreate': return t('media.dialog.path.videoCreate')
    case 'videoRetrieve': return t('media.dialog.path.videoRetrieve')
  }
}

function PathRow({ label, value, placeholder, onChange }: { label: string; value: string; placeholder: string; onChange: (v: string) => void }) {
  return (
    <>
      <span className="text-secondary">{label}</span>
      <Input value={value} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} className="font-mono text-[12px]" />
    </>
  )
}

function hasPaths(paths: MediaApiPaths): boolean {
  return Object.values(paths).some(v => typeof v === 'string' && v.trim())
}

function cleanPaths(paths: MediaApiPaths): MediaApiPaths {
  return Object.fromEntries(Object.entries(paths).filter(([, v]) => typeof v === 'string' && v.trim()).map(([k, v]) => [k, (v as string).trim()]))
}
