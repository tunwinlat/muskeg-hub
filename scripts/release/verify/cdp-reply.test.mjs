import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseCdpReply } from './cdp-reply.mjs'

test('CDP reply parsing requires a safe positive numeric request ID and one response field', () => {
  for (const invalid of [
    '{',
    'null',
    '[]',
    '{"method":"Runtime.executionContextCreated","params":{}}',
    '{"id":"1","result":{}}',
    '{"id":0,"result":{}}',
    '{"id":-1,"result":{}}',
    '{"id":1.5,"result":{}}',
    '{"id":9007199254740992,"result":{}}',
    '{"id":1}',
    '{"id":1,"result":[]}',
    '{"id":1,"result":{},"error":{"code":-1,"message":"unexpected"}}',
    '{"id":1,"error":{"message":"unexpected"}}',
  ]) assert.equal(parseCdpReply(invalid), undefined, invalid)
  assert.deepEqual(parseCdpReply('{"id":1,"result":{}}'), { id: 1, result: {} })
  assert.deepEqual(parseCdpReply('{"id":2,"error":{"code":-1,"message":"fixture"}}'), {
    id: 2, error: { code: -1, message: 'fixture' },
  })
})
