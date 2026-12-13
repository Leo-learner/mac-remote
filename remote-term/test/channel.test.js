import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fromB64u, randomBytes, toB64u } from '../shared/bytes.js';
import { Channel, ChannelError, answerResume, ephemeralKey, loginChallenge, openBox, pairChallenge, pairProof, pairingId, sealBox, startResume, verifyPairProof } from '../shared/channel.js';
import { OP, OUTER, controlFrame, dataFrame, handshakeFrame, parseInner, parseOuter } from '../shared/frames.js';

const dec = new TextDecoder(), enc = new TextEncoder();
const mkTicket = () => ({ tid: toB64u(randomBytes(16)), key: randomBytes(32) });
async function handshake(ticket = mkTicket(), lookup = async (tid) => (tid === ticket.tid ? { key: ticket.key } : null)) {
  const phone = await startResume(ticket), agent = await answerResume(phone.hello, lookup);
  return { phone, agent, phoneCh: await phone.finish(agent.welcome), agentCh: agent.channel };
}
const collect = () => { const out = []; return { out, deliver: (ct) => out.push(ct) }; };

test('resume handshake, ordering, non-extractable CryptoKey and WebCrypto interop', async () => {
  const { phoneCh, agentCh } = await handshake();
  const toA = collect(), toP = collect(), rx = [];
  for (const t of ['ls\r', 'echo 中文\r', 'x'.repeat(10_000)]) await phoneCh.send(enc.encode(t), toA.deliver);
  for (const f of toA.out) await agentCh.receive(f, (p) => rx.push(dec.decode(p)));
  assert.deepEqual(rx, ['ls\r', 'echo 中文\r', 'x'.repeat(10_000)]);
  await agentCh.send(enc.encode('output'), toP.deliver);
  let echoed = ''; await phoneCh.receive(toP.out[0], (p) => { echoed = dec.decode(p); });
  assert.equal(echoed, 'output');

  const tk = mkTicket(), key = await crypto.subtle.importKey('raw', tk.key, 'HKDF', false, ['deriveBits']);
  assert.equal(key.extractable, false);
  const p = await startResume({ tid: tk.tid, key }), a = await answerResume(p.hello, async () => ({ key: tk.key }));
  await p.finish(a.welcome);

  const sizes = [200_000, 1, 50_000, 3, 100_000], ord = collect(), seen = [];
  const c2 = await handshake();
  await Promise.all(sizes.map((s, i) => c2.phoneCh.send(new Uint8Array(s).fill(i), ord.deliver)));
  await Promise.all(ord.out.map((f) => c2.agentCh.receive(f, (pl) => seen.push([pl.length, pl[0]]))));
  assert.deepEqual(seen, sizes.map((s, i) => [s, i]));
});

test('handshake rejects unknown ticket, wrong key, tampering, MITM welcome, and replays', async () => {
  const tk = mkTicket(), lookup = async () => ({ key: tk.key }), p = await startResume(tk), other = await ephemeralKey();
  await assert.rejects(answerResume(p.hello, async () => null), { code: 'unknown-ticket' });
  await assert.rejects(answerResume(p.hello, async () => ({ key: randomBytes(32) })), { code: 'bad-ticket-proof' });
  await assert.rejects(answerResume({ ...p.hello, e: toB64u(other.pub) }, lookup), { code: 'bad-ticket-proof' });
  await assert.rejects(answerResume({ ...p.hello, n: toB64u(randomBytes(32)) }, lookup), { code: 'bad-ticket-proof' });
  await assert.rejects(answerResume({ ...p.hello, e: 'short' }, lookup), { code: 'bad-message' });
  await assert.rejects(answerResume({ ...p.hello, v: 2 }, lookup), { code: 'bad-message' });
  const a1 = await answerResume(p.hello, lookup);
  await assert.rejects(p.finish({ ...a1.welcome, e: toB64u((await ephemeralKey()).pub) }), { code: 'bad-agent-proof' });
  const wrong = await startResume({ tid: tk.tid, key: randomBytes(32) });
  await assert.rejects(wrong.finish(a1.welcome), { code: 'bad-agent-proof' });
  const phoneCh = await p.finish(a1.welcome), replay = await answerResume(p.hello, lookup), frames = collect();
  assert.notEqual(replay.welcome.e, a1.welcome.e);
  await phoneCh.send(enc.encode('rm -rf ~'), frames.deliver);
  await assert.rejects(replay.channel.receive(frames.out[0], () => {}), { code: 'bad-frame' });
});

test('dropped, replayed, tampered, and reflected frames fail; IV format matches spec', async () => {
  const { phoneCh, agentCh } = await handshake(), frames = collect();
  for (const t of ['a', 'b', 'c']) await phoneCh.send(enc.encode(t), frames.deliver);
  await assert.rejects((await handshake()).agentCh.receive(frames.out[0], () => {}), { code: 'bad-frame' });
  await assert.rejects(agentCh.receive(frames.out[1], () => {}), { code: 'bad-frame' });
  await assert.rejects(phoneCh.receive(frames.out[0], () => {}), { code: 'bad-frame' });
  const s2 = await handshake(), m2 = collect();
  await s2.phoneCh.send(enc.encode('a'), m2.deliver);
  await s2.agentCh.receive(m2.out[0], () => {});
  await assert.rejects(s2.agentCh.receive(m2.out[0], () => {}), { code: 'bad-frame' });
  const s3 = await handshake(), f3 = collect();
  await s3.phoneCh.send(enc.encode('echo hi'), f3.deliver);
  f3.out[0][3] ^= 1;
  await assert.rejects(s3.agentCh.receive(f3.out[0], () => {}), { code: 'bad-frame' });
  assert.deepEqual([...Channel.iv(2, 258n)], [0, 0, 0, 2, 0, 0, 0, 0, 0, 0, 1, 2]);
});

test('sealed boxes, ceremony challenges, pairing proof and frames', async () => {
  const agent = await ephemeralKey(), phone = await ephemeralKey(), relay = await ephemeralKey(), salt = randomBytes(32), ctx = randomBytes(32);
  const sealed = await sealBox({ privateKey: agent.privateKey, peerPub: phone.pub, salt, context: ctx }, 'ticket');
  assert.equal(dec.decode(await openBox({ privateKey: phone.privateKey, peerPub: agent.pub, salt, context: ctx }, sealed)), 'ticket');
  for (const bad of [{ privateKey: phone.privateKey, peerPub: agent.pub, salt: randomBytes(32), context: ctx }, { privateKey: phone.privateKey, peerPub: agent.pub, salt, context: randomBytes(32) }, { privateKey: relay.privateKey, peerPub: agent.pub, salt, context: ctx }]) {
    await assert.rejects(openBox(bad, sealed), { code: 'bad-box' });
  }
  const rn = randomBytes(32), ap = { hid: toB64u(randomBytes(16)), pub: agent.pub, nonce: randomBytes(32) };
  const base = toB64u(await loginChallenge({ relayNonce: rn, phonePub: phone.pub, agent: ap }));
  for (const v of [{ relayNonce: randomBytes(32), phonePub: phone.pub, agent: ap }, { relayNonce: rn, phonePub: relay.pub, agent: ap }, { relayNonce: rn, phonePub: phone.pub, agent: { ...ap, pub: relay.pub } }, { relayNonce: rn, phonePub: phone.pub, agent: { ...ap, nonce: randomBytes(32) } }, { relayNonce: rn, phonePub: phone.pub, agent: null }]) {
    assert.notEqual(toB64u(await loginChallenge(v)), base);
  }
  const secret = randomBytes(32), pid = await pairingId(secret), cd = enc.encode('{"type":"webauthn.create"}'), att = randomBytes(300);
  assert.equal(fromB64u(pid).length, 16);
  assert.notEqual(toB64u(await pairChallenge({ pid, phonePub: phone.pub, agentPub: agent.pub, agentNonce: ap.nonce })), toB64u(await pairChallenge({ pid, phonePub: relay.pub, agentPub: agent.pub, agentNonce: ap.nonce })));
  const proof = await pairProof(secret, cd, att);
  assert.equal(await verifyPairProof(secret, proof, cd, att), true);
  assert.equal(await verifyPairProof(randomBytes(32), proof, cd, att), false);
  assert.equal(await verifyPairProof(secret, proof, cd, randomBytes(300)), false);
  assert.equal(parseOuter(handshakeFrame({ t: 'hello', v: 1 })).type, OUTER.HANDSHAKE);
  assert.equal(parseOuter(new Uint8Array([9, 1, 2])), null);
  assert.deepEqual(parseInner(controlFrame({ t: 'list' })), { op: OP.CONTROL, message: { t: 'list' } });
  const out = parseInner(dataFrame(OP.OUTPUT, 7, 'héllo'));
  assert.equal(out.channel, 7); assert.equal(dec.decode(out.data), 'héllo');
  assert.equal(parseInner(new Uint8Array([OP.INPUT, 0, 0])), null);
  assert.equal(parseInner(new Uint8Array([99])), null);
  assert.ok(ChannelError);
});
