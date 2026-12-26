import { execFileSync } from 'child_process'

/** Run the configured shell as a file, even when its path contains spaces. */
export function readShellEnvironment(shell: string, env: NodeJS.ProcessEnv): string {
  return execFileSync(shell, ['-l', '-i', '-c', 'echo __ENV_START__ && env'], {
    encoding: 'utf-8',
    timeout: 5000,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
}
