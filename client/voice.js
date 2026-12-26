/* Kove voice. Each join gets a fresh ID and temporary relay credentials. */
globalThis.createVoice = function createVoice({ call, notify, audioRoot, change }) {
  let current = null;
  const maxParticipants = 4;
  const encoder = new TextEncoder();
  const isRelay = value => typeof value === "string" && !/[\r\n]/.test(value) &&
    /^candidate:\S+ \d+ (?:udp|tcp) \d+ \S+ \d+ typ relay(?: |$)/i.test(value);
  const isTurn = value => typeof value === "string" &&
    /^turns?:[^\s/?#@]+(?:\?transport=(?:tcp|udp))?$/i.test(value);

  function relays(bundle) {
    const servers = [];
    for (const entry of bundle?.iceServers || []) {
      const { urls, username, credential } = entry || {};
      if (typeof username !== "string" || !username.trim() ||
          typeof credential !== "string" || !credential.trim()) continue;
      const allowed = (Array.isArray(urls) ? urls : [urls]).filter(isTurn);
      if (allowed.length) servers.push({ urls: allowed, username, credential });
    }
    return servers;
  }

  function refresh(s) {
    if (current === s) change({ active: true, muted: s.muted, count: 1 + s.links.size });
  }

  function closeLink(s, id) {
    const link = s.links.get(id);
    if (!link) return;
    s.links.delete(id);
    clearTimeout(link.timer);
    link.pc.onicecandidate = link.pc.ontrack = link.pc.onconnectionstatechange = null;
    link.pc.close();
    if (link.audio) {
      link.audio.srcObject = null;
      link.audio.remove();
    }
  }

  async function unregister(s) {
    try { await call("leave", { room: s.room, peer: s.peer }); }
    catch { /* Server-side presence also expires when polling stops. */ }
  }

  function leave() {
    const s = current;
    if (!s) return;
    current = null;
    clearTimeout(s.poll);
    clearTimeout(s.deadline);
    for (const track of s.stream?.getTracks() || []) track.stop();
    for (const id of s.links.keys()) closeLink(s, id);
    s.servers = [];
    change({ active: false, muted: false, count: 0 });
    if (s.registering) return unregister(s);
  }

  function fail(s, message) {
    if (current !== s) return;
    void leave();
    notify(message);
  }

  function toggleMute() {
    const s = current;
    if (!s?.stream) return;
    s.muted = !s.muted;
    for (const track of s.stream.getAudioTracks()) track.enabled = !s.muted;
    refresh(s);
  }

  async function send(s, to, data) {
    if (s !== current || !s.links.has(to)) return;
    if (encoder.encode(JSON.stringify(data)).length > 24000) throw new Error("Signal too large");
    await call("signal", { peer: s.peer, to, room: s.room, data });
  }

  function connect(s, id) {
    const pc = new RTCPeerConnection({ iceServers: s.servers, iceTransportPolicy: "relay" });
    const link = { pc, queued: [], audio: null };
    s.links.set(id, link);
    const isLive = () => s === current && s.links.get(id) === link;
    const failed = () => {
      if (isLive()) fail(s, "The voice relay couldn’t connect. Voice has stopped.");
    };
    link.timer = setTimeout(failed, 25000);
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "connected") clearTimeout(link.timer);
      if (pc.connectionState === "failed") failed();
    };
    pc.onicecandidate = ({ candidate: offer }) => {
      if (!isLive() || !offer || !isRelay(offer.candidate)) return;
      // Only relay candidates cross the signaling channel. Omit related host addresses.
      const candidate = {
        candidate: offer.candidate.replace(/\s+raddr\s+\S+/ig, "").replace(/\s+rport\s+\d+/ig, ""),
        sdpMid: offer.sdpMid, sdpMLineIndex: offer.sdpMLineIndex
      };
      void send(s, id, { candidate }).catch(failed);
    };
    pc.ontrack = ({ track, streams }) => {
      if (!isLive() || track.kind !== "audio") return;
      if (!link.audio) {
        link.audio = document.createElement("audio");
        link.audio.autoplay = true;
        link.audio.playsInline = true;
        audioRoot.appendChild(link.audio);
      }
      link.audio.srcObject = streams?.[0] || new MediaStream([track]);
      link.audio.play().catch(() => {
        if (!isLive()) return;
        link.audio.controls = true;
        notify("Tap play to hear the room.");
      });
    };
    for (const track of s.stream.getAudioTracks()) pc.addTrack(track, s.stream);
    return link;
  }

  async function describe(s, id, pc, description) {
    if (current !== s) return;
    await pc.setLocalDescription(description);
    // Trickle ICE separately. Never send a gathered localDescription.
    const sdp = description.sdp
      .replace(/^a=(?:candidate:|remote-candidates:|end-of-candidates)[^\n]*\n?/gmi, "")
      .replace(/\bIN IP4 \S+/g, "IN IP4 0.0.0.0")
      .replace(/\bIN IP6 \S+/g, "IN IP6 ::");
    await send(s, id, { description: { type: description.type, sdp } });
  }

  async function receive(s, { from, data }) {
    const link = s.links.get(from);
    if (!link || !data || current !== s) return;
    const { pc, queued } = link;
    if (data.description) {
      const { type, sdp } = data.description;
      if (type !== (from < s.peer ? "offer" : "answer") || pc.remoteDescription ||
          typeof sdp !== "string" || /^a=candidate:|^m=(?!audio )/mi.test(sdp)) return;
      await pc.setRemoteDescription({ type, sdp });
      for (const ice of queued.splice(0)) await pc.addIceCandidate(ice);
      if (type === "offer") await describe(s, from, pc, await pc.createAnswer());
    } else if (isRelay(data.candidate?.candidate)) {
      if (pc.remoteDescription) await pc.addIceCandidate(data.candidate);
      else if (queued.length < 32) queued.push(data.candidate);
    }
  }

  async function poll(s) {
    if (current !== s) return;
    clearTimeout(s.deadline);
    s.deadline = setTimeout(() => fail(s, "Voice timed out. Your microphone is off."), 15000);
    try {
      s.registering = true;
      const { peers, signals } = await call("voice", { room: s.room, name: s.name, peer: s.peer });
      if (current !== s) return void unregister(s);
      const ids = new Set(peers.map(p => p.peer).filter(id => typeof id === "string" && id !== s.peer));
      if (ids.size >= maxParticipants) return fail(s, "Voice rooms hold up to four people.");
      for (const id of s.links.keys()) if (!ids.has(id)) closeLink(s, id);
      for (const id of ids) {
        if (current !== s) return;
        if (s.links.has(id)) continue;
        const { pc } = connect(s, id);
        // Exactly one offer per pair, even on simultaneous joins.
        if (s.peer < id) await describe(s, id, pc, await pc.createOffer());
      }
      for (const message of signals || []) await receive(s, message);
      if (current !== s) return;
      refresh(s);
      s.poll = setTimeout(() => void poll(s), 1500);
    } catch {
      fail(s, "Voice is full or unavailable. Your microphone is off.");
    }
  }

  // The Join voice button is the only entry point for microphone access.
  async function join(room, name) {
    if (current || !["lounge", "theater", "reading"].includes(room)) return;
    if (!globalThis.isSecureContext || !navigator.mediaDevices?.getUserMedia ||
        !globalThis.RTCPeerConnection || !globalThis.crypto?.randomUUID) {
      notify("Voice needs a secure browser with microphone support.");
      return;
    }
    if (navigator.userActivation && !navigator.userActivation.isActive) {
      notify("Tap Join voice to enable the microphone.");
      return;
    }
    const s = { room, name, peer: crypto.randomUUID(), links: new Map(), muted: false };
    current = s;
    try {
      s.servers = relays(await call("turn", {}));
      if (current !== s) return;
      if (!s.servers.length) throw new Error("Unavailable");
    } catch {
      fail(s, "Voice relay unavailable. Your microphone stayed off.");
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      if (current !== s) {
        for (const track of stream.getTracks()) track.stop();
        return;
      }
      s.stream = stream;
      if (!stream.getAudioTracks().length) throw new Error("No microphone");
      for (const track of stream.getAudioTracks()) {
        track.onended = () => fail(s, "Microphone disconnected. Voice has stopped.");
      }
      refresh(s);
      await poll(s);
    } catch {
      fail(s, "Microphone unavailable. Check your permission and try again.");
    }
  }

  return { join, leave, toggleMute };
};
