// Outbound WebSocket to the remote-term relay.
import WebSocket from 'ws';
import { linkFrame, parseLinkFrame } from '../shared/frames.js';

export function startRelayClient({ url, token, hello, onMessage, onFrame, onStatus }) {
  let socket = null, pingTimer = null, retryTimer = null, retryMs = 1000, stopped = false;
  const open = () => socket?.readyState === WebSocket.OPEN;

  function connect() {
    if (stopped) return;
    onStatus('connecting');
    const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` }, handshakeTimeout: 10_000, maxPayload: 1 << 20, perMessageDeflate: false });
    socket = ws;
    let awaitingPong = false;

    ws.on('open', () => {
      retryMs = 1000;
      ws._socket?.setNoDelay?.(true);
      ws.send(JSON.stringify(hello()));
      onStatus('connected');
      pingTimer = setInterval(() => { if (awaitingPong) return ws.terminate(); awaitingPong = true; ws.ping(); }, 20_000);
    });
    ws.on('pong', () => { awaitingPong = false; });
    ws.on('message', (data, isBinary) => {
      if (isBinary) { const f = parseLinkFrame(data); if (f) onFrame(f.linkId, f.payload); return; }
      try { onMessage(JSON.parse(data)); } catch {}
    });
    ws.on('error', (e) => onStatus('error', { message: e.message }));
    ws.on('close', (code) => {
      clearInterval(pingTimer);
      if (socket === ws) socket = null;
      onStatus('disconnected', { code });
      if (!stopped) {
        const delay = retryMs * (0.8 + Math.random() * 0.4);
        retryMs = Math.min(retryMs * 2, 30_000);
        retryTimer = setTimeout(connect, delay);
      }
    });
  }

  connect();
  return {
    sendJson: (m) => { if (open()) socket.send(JSON.stringify(m)); },
    sendFrame: (id, p) => { if (open()) socket.send(linkFrame(id, p), { binary: true }); },
    bufferedAmount: () => socket?.bufferedAmount ?? 0,
    stop() { stopped = true; clearInterval(pingTimer); clearTimeout(retryTimer); socket?.close(1000, 'agent stopping'); },
  };
}
