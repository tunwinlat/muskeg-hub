import { expect, it, mock } from 'bun:test';
import type { SessionToolContext } from '../context.ts';
import { SESSION_TOOL_DEFS } from '../tool-defs.ts';
import { handleListLinkedProjects, handleSendProjectMessage } from './project-links.ts';

const input = { projectId: 'peer', message: 'Confirm schema v2' };

it('exposes only discovery and messaging, and blocks sending in Explore', () => {
  const find = (name: string) => SESSION_TOOL_DEFS.find(d => d.name === name);
  expect(find('list_linked_projects')).toMatchObject({ safeMode: 'allow', readOnly: true, executionMode: 'registry' });
  expect(find('send_project_message')).toMatchObject({ safeMode: 'block', executionMode: 'registry' });
  expect(find('set_project_link')).toBeUndefined();
});

it('projects just the public fields and addresses a project without accepting session overrides', async () => {
  const send = mock(async () => ({ delivery: 'started', internal: 'omit' }));
  const ctx = { projectLinks: { send, list: async () => [{ projectId: 'peer', name: 'API', internal: 'omit' }] } } as unknown as SessionToolContext;
  expect((await handleListLinkedProjects(ctx)).content).toEqual([{ type: 'text', text: '[{"projectId":"peer","name":"API"}]' }]);
  const args = { ...input, sessionId: 'unrelated', attachments: ['omit'] };
  expect((await handleSendProjectMessage(ctx, args)).content).toEqual([{ type: 'text', text: '{"delivery":"started"}' }]);
  expect(send).toHaveBeenCalledWith('peer', input.message);
  for (const message of [' ', 'x'.repeat(4001)]) {
    expect((await handleSendProjectMessage(ctx, { ...input, message })).isError).toBe(true);
  }
  expect(send).toHaveBeenCalledTimes(1);
});

it('handles missing context and stale links without echoing internal errors', async () => {
  const refused = async () => { throw new Error('private-path'); };
  for (const ctx of [{}, { projectLinks: { list: refused, send: refused } }] as SessionToolContext[]) {
    for (const result of [await handleListLinkedProjects(ctx), await handleSendProjectMessage(ctx, input)]) {
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).not.toContain('private-path');
    }
  }
});
