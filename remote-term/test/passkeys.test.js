import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fromB64u, randomBytes, toB64u } from '../shared/bytes.js';
import { answerResume, ephemeralKey, loginChallenge, openBox, pairChallenge, pairProof, startResume } from '../shared/channel.js';
import { PasskeyAuthority } from '../agent/passkeys.js';
import { TicketStore } from '../agent/tickets.js';
import { SoftPasskey } from './helpers/authenticator.js';

const RP_ID = 'term.example.test', ORIGIN = `https://${RP_ID}`, dec = new TextDecoder();

async function setup({ now = Date.now, policy } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'rt-passkeys-')), changes = [];
  const tickets = await new TicketStore({ file: join(dir, 'tickets.json'), now, ...(policy ? { policy } : {}) }).load();
  const authority = await new PasskeyAuthority({ file: join(dir, 'credentials.json'), rpId: RP_ID, origin: ORIGIN, tickets, now, onChange: () => changes.push(1) }).load();
  return { dir, tickets, authority, changes };
}

async function pair(authority, passkey, { tamper = {} } = {}) {
  const { url, pid } = await authority.openPairing(), secret = fromB64u(new URL(url).hash.slice(1)), phone = await ephemeralKey();
  const start = await authority.pairStart({ pid, e: toB64u(phone.pub) });
  const expected = await pairChallenge({ pid, phonePub: phone.pub, agentPub: fromB64u(start.e), agentNonce: fromB64u(start.n) });
  assert.equal(start.options.challenge, toB64u(expected));
  const response = passkey.create(start.options, tamper.create);
  const proof = await pairProof(tamper.secret ?? secret, fromB64u(response.response.clientDataJSON), fromB64u(response.response.attestationObject));
  const result = await authority.pairFinish({ pid, hid: start.hid, response, proof: toB64u(proof), name: 'iPhone\x07 17 Pro' });
  const opened = await openBox({ privateKey: phone.privateKey, peerPub: fromB64u(start.e), salt: secret, context: expected }, fromB64u(result.sealed));
  return { result, ticket: JSON.parse(dec.decode(opened)), start, pid, secret };
}

async function login(authority, passkey, { relayNonce = randomBytes(32), tamper = {} } = {}) {
  const phone = await ephemeralKey(), agent = await authority.loginStart({ e: toB64u(phone.pub) });
  const challenge = await loginChallenge({ relayNonce, phonePub: phone.pub, agent: { hid: agent.hid, pub: fromB64u(agent.e), nonce: fromB64u(agent.n) } });
  const response = passkey.get({ challenge: toB64u(challenge), rpId: RP_ID }, tamper.get);
  const result = await authority.loginFinish({ hid: agent.hid, relayNonce: toB64u(tamper.relayNonce ?? relayNonce), e: toB64u(tamper.phonePub ?? phone.pub), response });
  return { result, ticket: JSON.parse(dec.decode(await openBox({ privateKey: phone.privateKey, peerPub: fromB64u(agent.e), context: challenge }, fromB64u(result.sealed)))) };
}

async function resumeWorks(tickets, ticket) {
  const p = await startResume({ tid: ticket.tid, key: fromB64u(ticket.k) });
  await p.finish((await answerResume(p.hello, async (tid) => tickets.use(tid))).welcome);
}

test('pairing stores passkey (0600), mints working ticket, QR single-use & expires', async () => {
  const { authority, tickets, changes, dir } = await setup(), pk = new SoftPasskey({ rpId: RP_ID, origin: ORIGIN });
  const { result, ticket, pid } = await pair(authority, pk);
  assert.equal(result.credentialId, pk.id); assert.equal(ticket.cid, pk.id);
  assert.equal(authority.publicCredentials()[0].name, 'iPhone 17 Pro'); assert.ok(changes.length >= 2);
  await resumeWorks(tickets, ticket);
  await authority.flush(); await tickets.flush();
  assert.equal((await stat(join(dir, 'credentials.json'))).mode & 0o777, 0o600);
  assert.equal(JSON.parse(await readFile(join(dir, 'credentials.json'), 'utf8')).credentials.length, 1);
  await assert.rejects(authority.pairStart({ pid, e: toB64u((await ephemeralKey()).pub) }), { code: 'pairing-closed' });

  let clock = 1_000_000;
  const s2 = await setup({ now: () => clock }), { pid: pid2 } = await s2.authority.openPairing();
  clock += 10 * 60_000 + 1;
  await assert.rejects(s2.authority.pairStart({ pid: pid2, e: toB64u((await ephemeralKey()).pub) }), { code: 'pairing-closed' });
  assert.equal(s2.authority.pairingState(), null);
});

test('pairing refuses bad proofs (3 closes window), wrong origin, or missing UV', async () => {
  const { authority } = await setup(), { pid } = await authority.openPairing();
  for (let i = 0; i < 3; i += 1) {
    const phone = await ephemeralKey(), start = await authority.pairStart({ pid, e: toB64u(phone.pub) });
    const response = new SoftPasskey({ rpId: RP_ID, origin: ORIGIN }).create(start.options);
    const proof = await pairProof(randomBytes(32), fromB64u(response.response.clientDataJSON), fromB64u(response.response.attestationObject));
    await assert.rejects(authority.pairFinish({ pid, hid: start.hid, response, proof: toB64u(proof) }), { code: 'bad-proof' });
  }
  await assert.rejects(authority.pairStart({ pid, e: toB64u((await ephemeralKey()).pub) }), { code: 'pairing-closed' });
  const s2 = await setup(), pk = new SoftPasskey({ rpId: RP_ID, origin: ORIGIN });
  await assert.rejects(pair(s2.authority, pk, { tamper: { create: { origin: 'https://evil.example' } } }), { code: 'bad-registration' });
  await assert.rejects(pair(s2.authority, pk, { tamper: { create: { flags: 0x01 } } }), { code: 'bad-registration' });
  assert.equal(s2.authority.credentials.length, 0);
});

test('login verifies assertion, rejects relay tampering / unknown / forged / replay, and handles removal & ticket policy', async () => {
  const s0 = await setup();
  await assert.rejects(s0.authority.loginStart({ e: toB64u((await ephemeralKey()).pub) }), { code: 'not-paired' });

  const { authority, tickets } = await setup(), pk = new SoftPasskey({ rpId: RP_ID, origin: ORIGIN }), stranger = new SoftPasskey({ rpId: RP_ID, origin: ORIGIN });
  await pair(authority, pk);
  const { result, ticket } = await login(authority, pk);
  assert.equal(result.credentialId, pk.id); await resumeWorks(tickets, ticket);
  await assert.rejects(login(authority, pk, { tamper: { relayNonce: randomBytes(32) } }), { code: 'bad-assertion' });
  await assert.rejects(login(authority, pk, { tamper: { phonePub: (await ephemeralKey()).pub } }), { code: 'bad-handshake' });
  await assert.rejects(login(authority, stranger), { code: 'unknown-credential' });
  await assert.rejects(login(authority, pk, { tamper: { get: { signWith: stranger.privateKey } } }), { code: 'bad-assertion' });
  await assert.rejects(login(authority, pk, { tamper: { get: { flags: 0x01 } } }), { code: 'bad-assertion' });
  await assert.rejects(login(authority, pk, { tamper: { get: { origin: 'https://evil.example' } } }), { code: 'bad-assertion' });

  const phone = await ephemeralKey(), agent = await authority.loginStart({ e: toB64u(phone.pub) }), rn = randomBytes(32);
  const ch = await loginChallenge({ relayNonce: rn, phonePub: phone.pub, agent: { hid: agent.hid, pub: fromB64u(agent.e), nonce: fromB64u(agent.n) } });
  const req = { hid: agent.hid, relayNonce: toB64u(rn), e: toB64u(phone.pub), response: pk.get({ challenge: toB64u(ch), rpId: RP_ID }) };
  await authority.loginFinish(req);
  await assert.rejects(authority.loginFinish(req), { code: 'handshake-expired' });

  assert.equal(authority.removeCredential(pk.id), true);
  assert.equal(tickets.use(ticket.tid), null);

  let clock = 5_000_000, allow = true;
  const sp = await setup({ now: () => clock, policy: () => allow });
  const { ticket: t2 } = await pair(sp.authority, new SoftPasskey({ rpId: RP_ID, origin: ORIGIN }));
  clock += 1000; assert.ok(sp.tickets.use(t2.tid)); assert.equal(sp.tickets.tickets[0].lastUsedAt, clock);
  allow = false; assert.equal(sp.tickets.use(t2.tid), null);
  allow = true; assert.equal(sp.tickets.use(t2.tid), null);
  const th = await setup({ policy: () => { throw new Error('bug'); } });
  assert.equal(th.tickets.use(th.tickets.mint({ credentialId: 'x' }).tid), null);
});
