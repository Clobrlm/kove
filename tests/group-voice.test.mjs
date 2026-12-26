import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const src = readFileSync(new URL("../client/group-voice.js", import.meta.url), "utf8");
const audio = { kind: "audio", source: "microphone" };
const ticket = { url: "wss://group.invalid", token: "mock", capacity: 77 };
const events = new Proxy({}, { get: (_, key) => key });

function setup(options = {}) {
  const calls = [], states = [], notices = [], rooms = [], elements = [];
  const mic = {
    stopped: 0, stop() { this.stopped++; },
    mute() { if (options.muteError) throw Error(); this.muted = true; },
    unmute() { this.muted = false; }
  };
  let requests = 0;
  class Room extends EventEmitter {
    constructor() {
      super();
      rooms.push(this);
      this.activeSpeakers = [];
      this.localParticipant = { name: "Self", publishTrack: async (track, config) => {
        this.published = { track, config };
      }};
      this.remoteParticipants = new Map();
      for (let i = 1; i <= (options.count || 0); i++) {
        const pub = { ...audio, setSubscribed(value) { this.subscribed = value; } };
        this.remoteParticipants.set(i, { name: "Guest " + i, audioTrackPublications: new Map([[i, pub]]) });
      }
    }
    connect(url, auth, config) {
      this.params = { url, auth, config };
      return options.connect;
    }
    disconnect(stop) { this.closed = stop; this.emit("Disconnected"); }
    dispose() { this.disposed = true; }
  }
  const sdk = {
    Room, RoomEvent: events, Track: { Kind: { Audio: "audio" }, Source: { Microphone: "microphone" } },
    createLocalAudioTrack() {
      requests++;
      if (options.denied) throw Error();
      return options.mic || mic;
    }
  };
  const env = {
    URL, isSecureContext: true, crypto: { randomUUID: () => "synthetic" },
    LivekitClient: options.offline ? undefined : sdk
  };
  vm.runInNewContext(src, env);
  const api = env.createGroupVoice({
    call: async (action, body) => { calls.push({ action, body }); return options.ticket || ticket; },
    audioRoot: { appendChild(el) { elements.push(el); } },
    change: state => states.push(state), notify: msg => notices.push(msg)
  });
  return { api, calls, states, rooms, notices, elements, mic, requests: () => requests };
}

test("77-person synthetic roster uses one room and never opens the microphone on join", async () => {
  const x = setup({ count: 76 });
  assert.equal(x.calls.length, 0);
  await x.api.join("reading", "Self");
  const r = x.rooms[0];
  assert.equal(x.calls[0].action, "conference");
  assert.equal(x.calls[0].body.room, "reading");
  assert.equal(r.params.config.autoSubscribe, false);
  assert.equal(x.states.at(-1).count, 77);
  assert.equal(x.states.at(-1).names[0], "Self");
  assert.equal(x.states.at(-1).muted, true);
  assert.equal(x.requests(), 0);
  assert.ok([...r.remoteParticipants.values()].every(p => [...p.audioTrackPublications.values()][0].subscribed));
  r.emit("ActiveSpeakersChanged", [r.remoteParticipants.get(3), r.localParticipant]);
  assert.deepEqual([...x.states.at(-1).speakers], ["Guest 3", "Self"]);
  const before = x.states.length;
  r.emit("ActiveSpeakersChanged", [r.remoteParticipants.get(3), r.localParticipant]);
  assert.equal(x.states.length, before);
  assert.equal(x.calls.length, 1);
  await x.api.leave();
  assert.ok(r.closed && r.disposed);
});

test("explicit unmute publishes one microphone and mute reuses it", async () => {
  const x = setup();
  await x.api.join("theater", "Self");
  await x.api.toggleMute();
  assert.equal(x.rooms[0].published.track, x.mic);
  assert.equal(x.rooms[0].published.config.source, "microphone");
  assert.equal(x.states.at(-1).muted, false);
  await x.api.toggleMute();
  assert.equal(x.mic.muted, true);
  await x.api.toggleMute();
  assert.equal(x.mic.muted, false);
  assert.equal(x.requests(), 1);
  x.rooms[0].emit("Disconnected");
  assert.ok(x.mic.stopped);
  assert.equal(x.states.at(-1).active, false);
  assert.equal(x.rooms[0].eventNames().length, 0);
});

test("only remote microphone audio attaches, with no duplication or leaked elements", async () => {
  const x = setup({ count: 1 });
  await x.api.join("lounge", "Self");
  const r = x.rooms[0], participant = r.remoteParticipants.get(1);
  const track = {
    kind: "audio",
    attach() { return { remove() { this.removed = true; } }; },
    detach(el) { this.detached = el; }
  };
  const pub = { ...audio, setSubscribed(v) { this.subscribed = v; } };
  r.emit("TrackPublished", pub, participant);
  assert.ok(pub.subscribed);
  r.emit("TrackSubscribed", track, { ...audio, source: "screen" }, participant);
  r.emit("TrackSubscribed", { kind: "video" }, pub, participant);
  assert.equal(x.elements.length, 0);
  r.emit("TrackSubscribed", track, pub, participant);
  r.emit("TrackSubscribed", track, pub, participant);
  assert.equal(x.elements.length, 1);
  r.emit("TrackUnsubscribed", track);
  assert.equal(track.detached, x.elements[0]);
  assert.ok(track.detached.removed);
  r.emit("TrackSubscribed", track, pub, participant);
  r.remoteParticipants.clear();
  r.emit("ParticipantDisconnected", participant);
  assert.equal(x.states.at(-1).count, 1);
  assert.ok(x.elements[1].removed);
  await x.api.leave();
});

test("missing SDK, wrong capacity, missing ticket or unencrypted provider never downgrades", async () => {
  for (const config of [{offline:true}, {ticket:{}}, {ticket:{...ticket, capacity:4}},
    {ticket:{...ticket, url:"ws://group.invalid"}}]) {
    const x = setup(config);
    await x.api.join("lounge", "Self");
    assert.equal(x.rooms.length, 0);
    assert.equal(x.requests(), 0);
    assert.equal(x.calls.length, 1);
    assert.equal(x.states.at(-1).active, false);
    assert.ok(x.notices.length);
  }
});

test("microphone denial preserves listening and failed mute stops capture", async () => {
  const a = setup({ denied: true });
  await a.api.join("lounge", "Self");
  await a.api.toggleMute();
  assert.ok(a.states.at(-1).muted && a.states.at(-1).active);
  await a.api.leave();
  const b = setup({ muteError: true });
  await b.api.join("lounge", "Self");
  await b.api.toggleMute();
  await b.api.toggleMute();
  assert.ok(b.mic.stopped && b.rooms[0].closed);
});

test("leaving during consent or signaling discards late results", async () => {
  const consent = Promise.withResolvers(), x = setup({ mic: consent.promise });
  await x.api.join("lounge", "Self");
  const enabling = x.api.toggleMute();
  await x.api.leave();
  consent.resolve(x.mic);
  await enabling;
  assert.ok(x.mic.stopped);
  assert.equal(x.rooms[0].published, undefined);
  const pending = Promise.withResolvers(), y = setup({ ticket: pending.promise });
  const joining = y.api.join("theater", "Self");
  await y.api.leave();
  pending.resolve(ticket);
  await joining;
  assert.equal(y.rooms.length, 0);
});
