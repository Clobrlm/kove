/* Private group voice. The caller loads the approved LiveKit SDK before joining. */
globalThis.createGroupVoice = function createGroupVoice({ call, notify, audioRoot, change }) {
  let current;
  const display = p => String(p?.name || "Guest").slice(0, 24);

  function show(s) {
    if (s !== current || !s.ready) return;
    change({ active: true, muted: s.muted, count: s.names.length,
      names: s.names, speakers: s.speakers });
  }

  function roster(s) {
    if (s !== current) return;
    const { localParticipant, remoteParticipants } = s.room;
    s.names = [display(localParticipant), ...Array.from(remoteParticipants.values(), display)];
    s.speakers = (s.room.activeSpeakers || []).map(display);
    show(s);
  }

  function detach(s, track) {
    const entry = s.audio.get(track);
    if (!entry) return;
    s.audio.delete(track);
    try { track.detach(entry.el); } catch { /* Already released by the SDK. */ }
    entry.el.remove();
  }

  async function release(room) {
    try { await room.disconnect(true); } catch { /* Connection may have been interrupted. */ }
    try { await room.dispose?.(); } catch { /* Already disposed. */ }
  }

  function leave() {
    const s = current;
    if (!s) return;
    current = undefined;
    s.ready = false;
    s.mic?.stop();
    if (s.unlock) document.removeEventListener("click", s.unlock);
    for (const track of s.audio.keys()) detach(s, track);
    for (const [event, fn] of s.handlers) s.room.off(event, fn);
    change({ active: false, muted: true, count: 0, names: [], speakers: [] });
    if (s.room) return release(s.room);
  }

  function bind(s) {
    const { room, sdk } = s;
    const on = (event, fn) => {
      const listener = (...args) => { if (s === current) fn(...args); };
      room.on(event, listener);
      s.handlers.push([event, listener]);
    };
    const E = sdk.RoomEvent;
    const microphone = pub => pub?.kind === sdk.Track.Kind.Audio &&
      pub.source === sdk.Track.Source.Microphone;
    const subscribe = pub => {
      if (microphone(pub) && !pub.isSubscribed) pub.setSubscribed(true);
    };
    const sync = () => {
      for (const p of room.remoteParticipants.values()) {
        for (const pub of p.audioTrackPublications.values()) subscribe(pub);
      }
      roster(s);
    };
    on(E.TrackPublished, subscribe);
    on(E.TrackSubscribed, (track, pub, owner) => {
      if (!microphone(pub) || track.kind !== sdk.Track.Kind.Audio || s.audio.has(track)) return;
      const el = track.attach();
      s.audio.set(track, { el, owner });
      audioRoot.appendChild(el);
    });
    on(E.TrackUnsubscribed, track => detach(s, track));
    on(E.ParticipantConnected, () => roster(s));
    on(E.ParticipantNameChanged, () => roster(s));
    on(E.ParticipantDisconnected, p => {
      for (const [track, item] of s.audio) if (item.owner === p) detach(s, track);
      roster(s);
    });
    on(E.ActiveSpeakersChanged, active => {
      // Level changes need no UI work unless speaker order or membership changes.
      const names = active.map(display);
      if (names.length === s.speakers.length && names.every((n, i) => s.speakers[i] === n)) return;
      s.speakers = names;
      show(s);
    });
    on(E.AudioPlaybackStatusChanged, () => {
      if (room.canPlaybackAudio || s.unlock) return;
      notify("Tap anywhere to hear the room.");
      s.unlock = () => {
        s.unlock = null;
        if (s === current) room.startAudio().catch(() => {
          if (s === current) notify("Allow audio playback for this tab.");
        });
      };
      document.addEventListener("click", s.unlock, { once: true });
    });
    on(E.Reconnecting, () => notify("Reconnecting to group voice…"));
    on(E.Reconnected, sync);
    on(E.Disconnected, () => {
      void leave();
      notify("Group voice disconnected. Your microphone is off.");
    });
    return sync;
  }

  async function join(room, name) {
    if (current || !["lounge", "theater", "reading"].includes(room)) return;
    const s = { muted: true, ready: false, audio: new Map(), handlers: [], names: [], speakers: [] };
    current = s;
    try {
      if (!globalThis.isSecureContext) throw new Error();
      const ticket = await call("conference", { room, name, peer: crypto.randomUUID() });
      if (current !== s) return;
      const url = new URL(ticket.url);
      if (url.protocol !== "wss:" || url.username || url.password || url.search || url.hash ||
          ticket.capacity !== 77 || typeof ticket.token !== "string" || !ticket.token.trim()) throw new Error();
      s.sdk = globalThis.LivekitClient;
      s.room = new s.sdk.Room();
      const sync = bind(s);
      await s.room.connect(url.href, ticket.token, { autoSubscribe: false });
      if (current !== s) return release(s.room);
      // Listening requires no media permissions, even in a full room.
      s.ready = true;
      sync();
    } catch {
      if (s !== current) return;
      void leave();
      notify("Group voice is unavailable or full. Your microphone is off.");
    }
  }

  async function toggleMute() {
    const s = current;
    if (!s?.ready || s.changing) return;
    s.changing = true;
    try {
      if (!s.mic) {
        const mic = await s.sdk.createLocalAudioTrack({
          echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1
        });
        if (s !== current) return mic.stop();
        s.mic = mic;
        await s.room.localParticipant.publishTrack(mic, {
          source: s.sdk.Track.Source.Microphone, dtx: true, stopMicTrackOnMute: true
        });
      } else if (s.muted) {
        await s.mic.unmute();
      } else {
        await s.mic.mute();
      }
      if (s !== current) return s.mic.stop();
      s.muted = !s.muted;
      show(s);
    } catch {
      if (s !== current) return s.mic?.stop();
      if (s.mic) {
        void leave();
        notify("Microphone control failed. Group voice has stopped.");
      } else {
        notify("Microphone unavailable. You can still listen.");
      }
    } finally {
      s.changing = false;
    }
  }

  return { join, leave, toggleMute };
};
