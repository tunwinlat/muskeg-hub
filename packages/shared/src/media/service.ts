import { getCredentialManager } from '../credentials/manager.ts';
import { loadStoredConfig } from '../config/storage.ts';
import type { LlmConnection } from '../config/llm-connections.ts';
import { regionalProviderBaseUrl } from '../config/pi-provider-ids.ts';
import { debug } from '../utils/debug.ts';
import { editImage, generateImage, generateVideo, inferMediaApiStyle, type MediaEndpoint } from './client.ts';
import { assertMediaOptionsAllowed, discardMediaOutput, MediaStore, type MediaInputOptions } from './store.ts';
import {
  MEDIA_ROLE_LABELS, MEDIA_ROLES, type MediaApiConfig, type MediaAsset, type MediaModelChoice, type MediaModelDefinition,
  type MediaOutput, type MediaProgress, type MediaRole, type MediaRoleChoices, type MediaSelection,
} from './types.ts';

/**
 * Media generation for a session. A model the user chose in the chat's media picker is always used
 * for its role. Otherwise: the session's own connection when it has a model for the role, then the
 * configured default media provider, then any connection that has one.
 */

export interface MediaTaskContext {
  /** The session's connection slug (undefined = workspace/app default). */
  sessionConnection?: string;
  /** Session data folder; results go to `<data>/media`. */
  dataFolderPath: string;
  /** Working directory, for resolving relative image paths. */
  workingDirectory?: string;
  /**
   * Folders input images (edit_image, generate_video) may come from (#32); see
   * mediaInputAllowedDirs(). Default: the data folder and the working directory.
   */
  allowedInputDirs?: string[];
  /** The chat's media picker. */
  selection?: MediaSelection;
  onProgress?: MediaProgress;
  signal?: AbortSignal;
}

export interface MediaToolResult {
  asset: MediaAsset;
  model: MediaModelDefinition;
  connection: { slug: string; name: string };
  /** The model came from the chat's media picker. */
  chosenInChat?: boolean;
  /** Something the agent should know (e.g. its requested model was overridden by the picker). */
  note?: string;
}

export function mediaApiFor(connection: LlmConnection): MediaApiConfig {
  return connection.mediaApi ?? { style: inferMediaApiStyle(connection.baseUrl) };
}

/** What media resolution reads from the config, loaded once per call and passed down (#42 O2). */
export interface MediaConfigSnapshot {
  connections: LlmConnection[];
  defaultLlmConnection?: string;
  defaultMediaConnection?: string;
}

export function loadMediaConfig(): MediaConfigSnapshot {
  try {
    const config = loadStoredConfig();
    return {
      connections: config?.llmConnections ?? [],
      defaultLlmConnection: config?.defaultLlmConnection,
      defaultMediaConnection: config?.defaultMediaConnection,
    };
  } catch {
    return { connections: [] };
  }
}

function withMedia(cfg: MediaConfigSnapshot): LlmConnection[] {
  return cfg.connections.filter(c => (c.mediaModels?.length ?? 0) > 0);
}

export function connectionsWithMedia(cfg: MediaConfigSnapshot = loadMediaConfig()): LlmConnection[] {
  return withMedia(cfg);
}

/** Whether any connection has a media model (media tools are offered only then). */
export function hasMediaModels(): boolean {
  try { return connectionsWithMedia().length > 0; } catch { return false; }
}

/** The connection and model behind a picker choice, if it is still set up. */
function findChoice(role: MediaRole, choice: MediaModelChoice | undefined, cfg: MediaConfigSnapshot): { connection: LlmConnection; model: MediaModelDefinition } | undefined {
  if (!choice) return undefined;
  const connection = cfg.connections.find(c => c.slug === choice.connection);
  const model = connection?.mediaModels?.find(m => m.role === role && m.id === choice.model);
  return connection && model ? { connection, model } : undefined;
}

/**
 * The picker choices that are no longer set up (the model or its connection was removed) and the
 * selection without them. The picker shows such a role as Automatic, so the server must use
 * Automatic too (#42 M5).
 */
export function pruneStaleMediaSelection(selection: MediaSelection | undefined, cfg: MediaConfigSnapshot = loadMediaConfig()): {
  selection: MediaSelection | undefined; stale: Array<{ role: MediaRole; choice: MediaModelChoice }>;
} {
  if (!selection) return { selection, stale: [] };
  const stale: Array<{ role: MediaRole; choice: MediaModelChoice }> = [];
  const kept: MediaSelection = {};
  for (const role of MEDIA_ROLES) {
    const choice = selection[role];
    if (!choice) continue;
    if (findChoice(role, choice, cfg)) kept[role] = choice;
    else stale.push({ role, choice });
  }
  return { selection: stale.length ? (Object.keys(kept).length ? kept : undefined) : selection, stale };
}

export function resolveMediaConnection(
  role: MediaRole, sessionConnection?: string, requestedModel?: string, selection?: MediaSelection, cfg: MediaConfigSnapshot = loadMediaConfig(),
): {
  connection: LlmConnection; model: MediaModelDefinition; chosenInChat?: boolean; note?: string;
} {
  const choice = selection?.[role];
  let staleNote: string | undefined;
  if (choice) {
    const found = findChoice(role, choice, cfg);
    if (found) {
      const note = requestedModel && requestedModel !== found.model.id
        ? `The user chose ${found.model.id} for ${MEDIA_ROLE_LABELS[role]} in this chat's media picker, so it was used instead of ${requestedModel}. They can change it in the picker.`
        : undefined;
      return { ...found, chosenInChat: true, ...(note && { note }) };
    }
    // The picker shows Automatic for a choice that is gone, so the server uses Automatic too.
    debug(`[media] ${MEDIA_ROLE_LABELS[role]} model ${choice.connection}/${choice.model} chosen in this chat is no longer set up; using Automatic`);
    staleNote = `The ${MEDIA_ROLE_LABELS[role]} model chosen in this chat (${choice.model}) is no longer set up, so Automatic was used. The user can pick another in the chat's media picker.`;
  }
  const candidates: LlmConnection[] = [];
  const push = (c: LlmConnection | null | undefined) => { if (c && !candidates.some(x => x.slug === c.slug)) candidates.push(c); };
  const bySlug = (slug: string | undefined) => (slug ? cfg.connections.find(c => c.slug === slug) : undefined);
  push(bySlug(sessionConnection ?? cfg.defaultLlmConnection));
  push(bySlug(cfg.defaultMediaConnection));
  for (const c of withMedia(cfg)) push(c);

  for (const connection of candidates) {
    const models = (connection.mediaModels ?? []).filter(m => m.role === role);
    if (models.length === 0) continue;
    if (requestedModel) {
      const match = models.find(m => m.id === requestedModel);
      if (match) return { connection, model: match, ...(staleNote && { note: staleNote }) };
      continue;
    }
    return { connection, model: models[0]!, ...(staleNote && { note: staleNote }) };
  }
  if (requestedModel) {
    throw new Error(`No connection has "${requestedModel}" as a ${MEDIA_ROLE_LABELS[role]} model. Use list_media_models to see what is available.`);
  }
  throw new Error(`No ${MEDIA_ROLE_LABELS[role]} model is set up. Add one in Settings → AI → (connection) → Media models.`);
}

/**
 * Media models were added or removed: rebuild every open session's tool set on its next message, so
 * generate_image and friends appear or go without a restart (#42 M6). Lazy import: session-scoped-tools
 * imports this file.
 */
export function invalidateMediaToolCaches(): void {
  import('../agent/session-scoped-tools.ts').then(m => m.invalidateAllSessionToolsCaches()).catch(() => {});
}

/** The API a connection without an explicit base URL talks to, when its provider has a known one. */
export function defaultMediaBaseUrl(connection: LlmConnection): string | undefined {
  const provider = connection.piAuthProvider;
  if (!provider) return undefined;
  const regional = regionalProviderBaseUrl(provider);
  if (regional) return regional;
  if (provider === 'openai') return 'https://api.openai.com/v1';
  if (provider === 'venice') return 'https://api.venice.ai/api/v1';
  return undefined;
}

/** The provider endpoint; streamed outputs are staged in the session's media folder (`store.dir`). */
async function endpointFor(connection: LlmConnection, store: MediaStore): Promise<MediaEndpoint> {
  const baseUrl = connection.baseUrl || defaultMediaBaseUrl(connection);
  if (!baseUrl) throw new Error(`Connection "${connection.name}" has no base URL for media requests. Set one in Settings → AI → (connection).`);
  // A local server set up without authentication (authType 'none') is called without a key (#42 L4).
  const apiKey = connection.authType === 'none' ? undefined : await getCredentialManager().getLlmApiKey(connection.slug);
  if (!apiKey && connection.authType !== 'none') throw new Error(`Connection "${connection.name}" has no API key.`);
  return { baseUrl, ...(apiKey && { apiKey }), api: mediaApiFor({ ...connection, baseUrl }), mediaDir: store.dir };
}

export interface ImageRequest { prompt: string; model?: string; options?: Record<string, unknown> }
export interface EditRequest extends ImageRequest { image?: string }
export interface VideoRequest extends ImageRequest { image?: string }

/** An abort error for a stopped call (the signal's own reason when it is one). */
function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error && reason.name === 'AbortError') return reason;
  const error = new Error('The media request was cancelled.');
  error.name = 'AbortError';
  return error;
}

/** Stop before any (more) work once the call is cancelled. */
function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortError(signal);
}

/**
 * Save a finished output, unless the call was cancelled meanwhile: a stopped job writes nothing
 * (the provider may have finished in the same poll), and its result has no reader (#29).
 */
function saveUnlessAborted(store: MediaStore, output: MediaOutput, meta: Parameters<MediaStore['save']>[1], signal?: AbortSignal): MediaAsset {
  if (signal?.aborted) {
    discardMediaOutput(output);
    throw abortError(signal);
  }
  try {
    return store.save(output, meta);
  } catch (error) {
    discardMediaOutput(output);
    throw error;
  }
}

export async function runGenerateImage(ctx: MediaTaskContext, req: ImageRequest): Promise<MediaToolResult> {
  throwIfAborted(ctx.signal);
  assertMediaOptionsAllowed(req.options);
  const { connection, model, ...pick } = resolveMediaConnection('image', ctx.sessionConnection, req.model, ctx.selection);
  const store = new MediaStore(ctx.dataFolderPath);
  const output = await generateImage(await endpointFor(connection, store), model, req, ctx.signal);
  const asset = saveUnlessAborted(store, output, { model: model.id, connection: connection.slug, prompt: req.prompt }, ctx.signal);
  return { asset, model, connection: { slug: connection.slug, name: connection.name }, ...pick };
}

function inputOptions(ctx: MediaTaskContext): MediaInputOptions {
  return {
    allowedDirs: ctx.allowedInputDirs ?? [ctx.dataFolderPath, ...(ctx.workingDirectory ? [ctx.workingDirectory] : [])],
    ...(ctx.workingDirectory && { baseDir: ctx.workingDirectory }),
  };
}

export async function runEditImage(ctx: MediaTaskContext, req: EditRequest): Promise<MediaToolResult> {
  throwIfAborted(ctx.signal);
  assertMediaOptionsAllowed(req.options);
  const store = new MediaStore(ctx.dataFolderPath);
  const { image, path } = store.readImage(req.image, inputOptions(ctx));
  const { connection, model, ...pick } = resolveMediaConnection('image-edit', ctx.sessionConnection, req.model, ctx.selection);
  const output = await editImage(await endpointFor(connection, store), model, req, image, ctx.signal);
  const asset = saveUnlessAborted(store, output, { model: model.id, connection: connection.slug, prompt: req.prompt, source: path }, ctx.signal);
  return { asset, model, connection: { slug: connection.slug, name: connection.name }, ...pick };
}

export async function runGenerateVideo(ctx: MediaTaskContext, req: VideoRequest): Promise<MediaToolResult> {
  throwIfAborted(ctx.signal);
  assertMediaOptionsAllowed(req.options);
  const store = new MediaStore(ctx.dataFolderPath);
  const source = req.image ? store.readImage(req.image, inputOptions(ctx)) : undefined;
  const role: MediaRole = source ? 'image-to-video' : 'text-to-video';
  const { connection, model, ...pick } = resolveMediaConnection(role, ctx.sessionConnection, req.model, ctx.selection);
  const output = await generateVideo(await endpointFor(connection, store), model, req, source?.image, ctx.onProgress, ctx.signal);
  const asset = saveUnlessAborted(store, output, {
    model: model.id, connection: connection.slug, prompt: req.prompt, ...(source && { source: source.path }),
  }, ctx.signal);
  return { asset, model, connection: { slug: connection.slug, name: connection.name }, ...pick };
}

/** Text for list_media_models: every connection's media models by role, marking the session's. */
export function describeMediaModels(sessionConnection?: string, dataFolderPath?: string, selection?: MediaSelection): string {
  const cfg = loadMediaConfig();
  const own = sessionConnection ?? cfg.defaultLlmConnection;
  const connections = connectionsWithMedia(cfg);
  if (connections.length === 0) {
    return 'No media models are set up. The user can add them in Settings → AI → (a connection) → Media models.';
  }
  const lines: string[] = [];
  for (const c of connections) {
    lines.push(`${c.name} (${c.slug})${c.slug === own ? ' — this session\'s connection, used first' : ''}:`);
    for (const role of Object.keys(MEDIA_ROLE_LABELS) as MediaRole[]) {
      const models = (c.mediaModels ?? []).filter(m => m.role === role);
      if (models.length) lines.push(`  ${MEDIA_ROLE_LABELS[role]}: ${models.map(m => m.name ? `${m.id} (${m.name})` : m.id).join(', ')}`);
    }
  }
  const chosen = MEDIA_ROLES.flatMap(role => {
    const found = findChoice(role, selection?.[role], cfg);
    return found ? [`  ${MEDIA_ROLE_LABELS[role]}: ${found.model.id} on ${found.connection.name}`] : [];
  });
  if (chosen.length) {
    lines.push('', 'Chosen by the user in this chat\'s media picker (always used for these roles; the model argument is ignored):', ...chosen);
  }
  if (dataFolderPath) {
    const recent = new MediaStore(dataFolderPath).list().slice(-5);
    if (recent.length) {
      lines.push('', 'Recent media in this session (newest last):');
      for (const a of recent) lines.push(`  ${a.kind}: ${a.path} — "${a.prompt.slice(0, 80)}" (${a.model})`);
    }
  }
  return lines.join('\n');
}

/** Options for the chat's media picker: per role, every model set up for it and what is used now. */
export function mediaChoices(sessionConnection?: string, selection?: MediaSelection, cfg: MediaConfigSnapshot = loadMediaConfig()): MediaRoleChoices[] {
  const connections = connectionsWithMedia(cfg);
  return MEDIA_ROLES.flatMap((role): MediaRoleChoices[] => {
    const options = connections.flatMap(c => (c.mediaModels ?? []).filter(m => m.role === role).map(m => ({
      connection: c.slug, connectionName: c.name, model: m.id, ...(m.name && { name: m.name }),
    })));
    if (options.length === 0) return [];
    const selected = findChoice(role, selection?.[role], cfg) ? selection![role] : undefined;
    let automatic: MediaModelChoice | undefined;
    try {
      const auto = resolveMediaConnection(role, sessionConnection, undefined, undefined, cfg);
      automatic = { connection: auto.connection.slug, model: auto.model.id };
    } catch { /* none */ }
    return [{ role, label: MEDIA_ROLE_LABELS[role], options, ...(selected && { selected }), ...(automatic && { automatic }) }];
  });
}

/** Keep only well-formed picker entries for known roles. */
export function sanitizeMediaSelection(value: unknown): MediaSelection | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const out: MediaSelection = {};
  for (const role of MEDIA_ROLES) {
    const choice = (value as Record<string, unknown>)[role] as Partial<MediaModelChoice> | undefined;
    if (choice && typeof choice.connection === 'string' && typeof choice.model === 'string' && choice.connection && choice.model) {
      out[role] = { connection: choice.connection, model: choice.model };
    }
  }
  return Object.keys(out).length ? out : undefined;
}
