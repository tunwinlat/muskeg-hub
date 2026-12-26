import type { SessionToolContext } from '../context.ts';
import { errorResponse, successResponse } from '../response.ts';

export async function handleListLinkedProjects(ctx: SessionToolContext) {
  if (!ctx.projectLinks) return errorResponse('Project links unavailable.');
  try {
    const peers = await ctx.projectLinks.list();
    return successResponse(JSON.stringify(peers.map(({ projectId, name }) => ({ projectId, name }))));
  } catch {
    return errorResponse('Cannot list linked projects. Check the current orchestrator and workspace.');
  }
}

export async function handleSendProjectMessage(ctx: SessionToolContext, args: { projectId: string; message: string }) {
  if (!ctx.projectLinks) return errorResponse('Project links unavailable.');
  const { projectId, message } = args;
  if (typeof projectId !== 'string' || !projectId.trim() || projectId.length > 200 ||
      typeof message !== 'string' || !message.trim() || message.length > 4000) {
    return errorResponse('Supply a linked project ID and a message of 1 to 4000 characters.');
  }
  try {
    const { delivery } = await ctx.projectLinks.send(projectId, message);
    return successResponse(JSON.stringify({ delivery }));
  } catch {
    return errorResponse('Delivery unconfirmed. Check the link and recipient availability before retrying.');
  }
}
