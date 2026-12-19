/**
 * Run by validate-file-path-default-config-dir.test.ts in a child `bun` process whose HOME and
 * CRAFT_CONFIG_DIR are set before start (Bun caches os.homedir() at startup, so a test cannot move
 * it in-process). Prints, as JSON, whether path validation or a verified read succeeded.
 */
import { validateFilePath, withValidatedFile } from '../../file-access'

const out: Record<string, string> = {}
const [first, ...rest] = process.argv.slice(2)
for (const target of first === '--read' ? rest : [first!, ...rest]) {
  try {
    out[target] = first === '--read'
      ? `read:${await withValidatedFile(target, [], ({ handle }) => handle.readFile('utf-8'))}`
      : `resolved:${await validateFilePath(target)}`
  } catch (e) {
    out[target] = `rejected:${(e as Error).message}`
  }
}
console.log(JSON.stringify(out))
