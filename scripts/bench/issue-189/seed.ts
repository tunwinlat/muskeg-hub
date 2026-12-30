import { join } from 'node:path'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createWorkspaceAtPath } from '@craft-agent/shared/workspaces'
import { saveConfig, ensureConfigDir } from '@craft-agent/shared/config'
import { createSession, saveSession, loadSession } from '@craft-agent/shared/sessions'
ensureConfigDir()
const root = join(process.env.CRAFT_CONFIG_DIR!, 'workspaces', 'qa')
const ws = createWorkspaceAtPath(root, 'Synthetic QA')
saveConfig({workspaces:[{id:ws.id,name:'Synthetic QA',rootPath:root,createdAt:Date.now()}],activeWorkspaceId:ws.id,activeSessionId:null,llmConnections:[]} as any)
const s = await createSession(root, {name:'Atlas · Orchestrator', projectId:'atlas'} as any)
const full = loadSession(root,s.id)!
full.messages = Array.from({length:240},(_,i)=>({id:`message-${i}`,type:i%2?'assistant':'user',content:i%2?`Synthetic response ${i}: The project review is complete. Findings and next steps are available for the team.`:`Synthetic request ${i}: Please review this item and report the outcome.`,timestamp:Date.now()-1000*(240-i),...(i%4===0?{teamReport:{fromSessionId:`child-${i}`,profileName:'Synthetic Reviewer',role:'Reviewer',teamName:'Synthetic Team',outcome:'delivered'}}:{})} as any))
await saveSession(full)
for (let i = 1; i <= 3; i++) {
  const child = await createSession(root, { name: `Synthetic failed delegation ${i}`, projectId: 'atlas', parentSessionId: s.id })
  const stored = loadSession(root, child.id)!
  stored.delegation = { kind: 'team', status: 'failed', title: `Synthetic failure ${i}`, task: 'Review the synthetic item', summary: 'Synthetic failure', startedAt: Date.now() - 1000, updatedAt: Date.now() }
  await saveSession(stored)
}
const dir=join(root,'projects','atlas');mkdirSync(dir,{recursive:true});writeFileSync(join(dir,'config.json'),JSON.stringify({id:'atlas',slug:'atlas',name:'Atlas',mode:'orchestration',orchestratorSessionId:s.id,createdAt:Date.now(),updatedAt:Date.now()}))
