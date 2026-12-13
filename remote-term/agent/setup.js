// Connect this Mac to a relay: node agent/setup.js <wss://host/agent> [--origin https://host] [--force]
import { createHash, randomBytes } from 'node:crypto';
import { access } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { checkConfig, paths, writeJson } from './config.js';

const { values, positionals } = parseArgs({ allowPositionals: true, options: { origin: { type: 'string' }, force: { type: 'boolean', default: false } } });
const [relayUrl] = positionals;
if (!relayUrl) { console.error('usage: node agent/setup.js <wss://host/agent> [--origin https://host] [--force]'); process.exit(1); }
if (!values.force && await access(paths.config).then(() => true, () => false)) {
  console.error(`${paths.config} already exists (pass --force to replace)`); process.exit(1);
}
const deviceToken = randomBytes(32).toString('base64url');
const config = { relayUrl, deviceToken, ...(values.origin ? { origin: values.origin } : {}) };
checkConfig(config);
await writeJson(paths.config, config);
console.log(`wrote ${paths.config}\nAGENT_TOKEN_SHA256=${createHash('sha256').update(deviceToken).digest('hex')}`);
