import { stripPiPrefix } from './custom-endpoint-models.ts'

/** A Standard Private turn may use only the selected direct OpenAI Pi model. */
export function assertPrivatePiModel(model: { id: string; provider: string; baseUrl: string }, requested: string): void {
  if (!requested || model.id !== stripPiPrefix(requested) || model.provider !== 'openai' ||
      model.baseUrl !== 'https://api.openai.com/v1') {
    throw new Error('Private Pi model is unavailable')
  }
}
