// Included only by the separately identified, disposable verification package.
import { createFixtureClaim } from './claim.mjs';

interface FixtureTuple {
  sessionId: string;
  workspaceId: string;
  connectionSlug: string | undefined;
  stage: string;
  permissionMode: string;
}

interface WorkerLease {
  controllerHome: string;
  stage: string;
  check(tuple: FixtureTuple): Promise<void>;
  assertCurrent(tuple: FixtureTuple): void;
}

type Forward = (params: object) => Promise<unknown>;

export interface InstalledFixture {
  readonly controllerHome: string;
  readonly stage: string;
  request(method: string, params: object | undefined, forward: Forward): Promise<unknown>;
}

let claim: ((tuple: FixtureTuple) => Promise<WorkerLease>) | undefined;

function requireSafe(tuple: FixtureTuple): FixtureTuple {
  if (tuple.permissionMode !== 'safe' || tuple.connectionSlug !== 'chatgpt-codex-native') {
    throw new Error('Synthetic Codex fixture session refused');
  }
  return tuple;
}

export async function claimInstalledFixture(readTuple: () => FixtureTuple): Promise<InstalledFixture | undefined> {
  const root = process.env.MUSKEG_TEST_CODEX_ROOT;
  if (process.platform !== 'darwin' || !root) return undefined;
  claim ??= createFixtureClaim(root);
  const lease = await claim!(requireSafe(readTuple()));
  let opening = false;
  let threadId: string | undefined;
  let used = false;
  return {
    controllerHome: lease.controllerHome,
    stage: lease.stage,
    async request(method, params, forward) {
      await lease.check(requireSafe(readTuple()));
      lease.assertCurrent(requireSafe(readTuple()));
      if (method === 'thread/start' && !opening) {
        opening = true;
        const result = await forward({
          cwd: lease.stage,
          environments: [{ environmentId: 'workspace', cwd: lease.stage, runtimeWorkspaceRoots: [lease.stage] }],
          model: 'gpt-5.4', modelProvider: 'fixture', approvalPolicy: 'never', sandbox: 'read-only', ephemeral: false,
        }) as { thread?: { id?: string; environments?: Array<{ environmentId?: string; cwd?: string }> } };
        const environments = result?.thread?.environments;
        if (!result?.thread?.id || environments?.length !== 1 || environments[0]?.environmentId !== 'workspace'
          || environments[0].cwd !== lease.stage) throw new Error('Synthetic Codex executor selection refused');
        threadId = result.thread.id;
        return result;
      }
      if (method === 'turn/start' && threadId && !used) {
        const turn = params as { threadId?: string; input?: Array<{ type: string; text?: string }> } | undefined;
        const input = turn?.input;
        const prompt = 'Read the staged synthetic workspace file.';
        if (turn?.threadId !== threadId || input?.length !== 1 || input[0]?.type !== 'text'
          || !input[0].text?.endsWith(prompt)) throw new Error('Synthetic Codex input refused');
        used = true;
        return forward({
          threadId, approvalPolicy: 'never', sandboxPolicy: { type: 'externalSandbox', networkAccess: 'restricted' },
          input: [{ type: 'text', text: prompt, text_elements: [] }],
        });
      }
      throw new Error('Synthetic Codex fixture operation refused');
    },
  };
}
