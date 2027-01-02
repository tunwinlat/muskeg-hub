import { expect, test } from 'bun:test'
import { assertPrivatePiModel } from './private-model-pin'

test('pins Private Pi to its exact direct OpenAI model and endpoint', () => {
  const model = { id: 'model', provider: 'openai', baseUrl: 'https://api.openai.com/v1' }
  expect(() => assertPrivatePiModel(model, 'pi/model')).not.toThrow()
  for (const changed of [{ id: 'other' }, { provider: 'other' }, { baseUrl: 'https://other.invalid/v1' }]) {
    expect(() => assertPrivatePiModel({ ...model, ...changed }, 'pi/model')).toThrow()
  }
})
