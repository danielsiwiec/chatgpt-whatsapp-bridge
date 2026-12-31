import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import worker from '../worker/index.js'

const root = fileURLToPath(new URL('../', import.meta.url))
const check = process.argv[2] === '--check'
const file = check ? 'hosting.example.json' : 'hosting.json'
const config = JSON.parse(await readFile(join(root, '.openai', file), 'utf8'))
if (
  typeof config.project_id !== 'string' ||
  !config.project_id.trim() ||
  (!check && config.project_id === 'REPLACE_WITH_PROJECT_ID') ||
  config.static ||
  !Array.isArray(config.capabilities) ||
  !config.capabilities.includes('mcp') ||
  config.d1 !== 'DB' ||
  typeof worker.fetch !== 'function'
) throw Error('Check the private project ID, MCP capability, DB binding and Worker entry point.')

const out = check ? await mkdtemp(join(tmpdir(), 'relay-check-')) : join(root, 'dist')
try {
  if (!check) await rm(out, { recursive: true, force: true })
  for (const dir of ['server', '.openai', 'drizzle']) {
    await mkdir(join(out, dir), { recursive: true })
  }
  await copyFile(join(root, 'worker/index.js'), join(out, 'server/index.js'))
  await copyFile(join(root, 'drizzle/0000_bridge.sql'), join(out, 'drizzle/0000_bridge.sql'))
  await copyFile(join(root, 'drizzle/0001_watches.sql'), join(out, 'drizzle/0001_watches.sql'))
  await copyFile(join(root, 'drizzle/0002_registration.sql'), join(out, 'drizzle/0002_registration.sql'))
  await copyFile(join(root, 'drizzle/0003_conversations.sql'), join(out, 'drizzle/0003_conversations.sql'))
  await copyFile(join(root, 'drizzle/0004_unified.sql'), join(out, 'drizzle/0004_unified.sql'))
  await copyFile(join(root, 'drizzle/0005_support.sql'), join(out, 'drizzle/0005_support.sql'))
  await writeFile(join(out, '.openai/hosting.json'), JSON.stringify(config, null, 2) + '\n')
  console.log(check ? 'Relay package verified' : 'Built relay in dist/')
} finally {
  if (check) await rm(out, { recursive: true, force: true })
}
