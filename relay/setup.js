// Create or rotate relay secrets: node relay/setup.js --env relay/.env [--totp-only] [--agent-hash <hex>] [--password-stdin]
import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { base32Encode, hashPassword } from './auth.js';

const args = process.argv.slice(2);
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const envFile = opt('--env');
if (!envFile) { console.error('用法：node setup.js --env <文件> [--totp-only] [--agent-hash <hex>] [--password-stdin]'); process.exit(1); }

const askHidden = (prompt) => new Promise((resolve, reject) => {
  const { stdin, stdout } = process;
  if (!stdin.isTTY) return reject(new Error('no terminal: use --password-stdin'));
  stdout.write(prompt);
  stdin.setRawMode(true); stdin.setEncoding('utf8'); stdin.resume();
  let val = '';
  const onData = (chunk) => {
    for (const c of chunk) {
      if (c === '\r' || c === '\n') { stdin.setRawMode(false); stdin.pause(); stdin.off('data', onData); stdout.write('\n'); return resolve(val); }
      if (c === '\x03') process.exit(130);
      if (c === '\x7f' || c === '\b') val = val.slice(0, -1);
      else val += c;
    }
  };
  stdin.on('data', onData);
});

const readStdin = async () => { let s = ''; for await (const c of process.stdin) s += c; return s.replace(/\r?\n$/, ''); };

const existing = await readFile(envFile, 'utf8').catch(() => '');
const values = {};
if (!args.includes('--totp-only')) {
  const fromStdin = args.includes('--password-stdin');
  const pw = fromStdin ? await readStdin() : await askHidden('登录密码（至少 12 位，不回显）：');
  if (pw.length < 12) { console.error('✗ 密码至少 12 位。'); process.exit(1); }
  if (!fromStdin && (await askHidden('再输一次同样的密码：')) !== pw) { console.error('✗ 两次密码不一致。'); process.exit(1); }
  values.PASSWORD_HASH = await hashPassword(pw);
}
if (!args.includes('--keep-totp')) values.TOTP_SECRET = base32Encode(randomBytes(20));

const agentHash = opt('--agent-hash');
if (agentHash) {
  if (!/^[0-9a-f]{64}$/i.test(agentHash)) { console.error('✗ --agent-hash 必须是 64 位十六进制'); process.exit(1); }
  values.AGENT_TOKEN_SHA256 = agentHash.toLowerCase();
}

const lines = existing.split('\n').filter((l, i, a) => l !== '' || i < a.length - 1);
for (const [k, v] of Object.entries(values)) {
  const i = lines.findIndex((l) => l.startsWith(`${k}=`));
  if (i >= 0) lines[i] = `${k}=${v}`; else lines.push(`${k}=${v}`);
}
await writeFile(envFile, `${lines.join('\n')}\n`, { mode: 0o600 });
console.log(`\n✓ 已写入 ${envFile}：${Object.keys(values).join(', ')}`);

if (values.TOTP_SECRET) {
  const issuer = opt('--issuer') ?? 'Orbit';
  const originLine = lines.find((l) => l.startsWith('PUBLIC_ORIGIN='))?.slice(14);
  let account = opt('--account');
  try { account ??= new URL(originLine).host; } catch { account ??= 'owner'; }
  const uri = `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(account)}?secret=${values.TOTP_SECRET}&issuer=${encodeURIComponent(issuer)}`;
  console.log(`\nTOTP URI: ${uri}`);
  console.log(`设置密钥：${values.TOTP_SECRET.match(/.{1,4}/g).join(' ')}\n`);
}
process.exit(0);
