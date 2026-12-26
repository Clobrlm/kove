// Private voice, disabled until Cloud credentials and an explicit server flag exist.
// Deployed with the authenticated room handler. The browser never chooses an issuer or endpoint.
const KOVE_VOICE_LIMIT = 77;
const KOVE_ROOM_DEFAULTS = Object.freeze({
  maxParticipants: KOVE_VOICE_LIMIT, emptyTimeout: 300, departureTimeout: 120
});

function groupEnabled(env) {
  return env?.LIVEKIT_ENABLED === "true" &&
    typeof env.LIVEKIT_URL === "string" &&
    /^wss:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.livekit\.cloud\/?$/.test(env.LIVEKIT_URL) &&
    typeof env.LIVEKIT_API_KEY === "string" && /^[A-Za-z0-9_-]{8,256}$/.test(env.LIVEKIT_API_KEY) &&
    typeof env.LIVEKIT_API_SECRET === "string" && /^[\x21-\x7e]{32,512}$/.test(env.LIVEKIT_API_SECRET) &&
    env.LIVEKIT_API_KEY !== env.LIVEKIT_API_SECRET;
}

async function conference(env, {room, actor, name, peer} = {}) {
  if (!groupEnabled(env)) return fail("Group voice is unavailable.", 503);
  if (!["lounge", "reading", "theater"].includes(room) ||
      typeof actor !== "string" || !/^[a-f0-9]{64}$/.test(actor) ||
      typeof peer !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(peer)) {
    return fail("Invalid voice session.", 400);
  }
  const url = env.LIVEKIT_URL.replace(/\/$/, "");
  const roomName = "kove-" + room;
  const label = typeof name === "string" && name.length <= 24 ?
    name.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, "").trim() : "";
  const encoder = new TextEncoder();
  function encode(bytes) {
    return btoa(String.fromCharCode(...new Uint8Array(bytes)))
      .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }
  const part = object => encode(encoder.encode(JSON.stringify(object)));
  try {
    const key = await crypto.subtle.importKey("raw", encoder.encode(env.LIVEKIT_API_SECRET),
      {name:"HMAC", hash:"SHA-256"}, false, ["sign"]);
    const sign = async data => encode(await crypto.subtle.sign("HMAC", key, encoder.encode(data)));
    async function tokenFor(claims, lifetime) {
      const now = Math.floor(Date.now() / 1000);
      const body = {iss:env.LIVEKIT_API_KEY, nbf:now-5, iat:now, exp:now+lifetime, jti:crypto.randomUUID(), ...claims};
      const input = part({alg:"HS256", typ:"JWT"}) + "." + part(body);
      return input + "." + await sign(input);
    }

    // A single bounded deadline covers lookup, first-use creation and read-back.
    const signal = AbortSignal.timeout(8500);
    async function service(create) {
      const method = create ? "CreateRoom" : "ListRooms";
      const params = create ? {name:roomName, ...KOVE_ROOM_DEFAULTS} : {names:[roomName]};
      const admin = await tokenFor({video:create ? {roomCreate:true} : {roomList:true}}, 30);
      const endpoint = "https://" + url.slice(6) + "/twirp/livekit.RoomService/" + method;
      const response = await fetch(endpoint, {
        method:"POST", redirect:"error", signal,
        headers:{"Content-Type":"application/json", Authorization:"Bearer " + admin},
        body:JSON.stringify(params)
      });
      // A concurrent caller may have created this room. Still require the authoritative read-back.
      if (create && response.status === 409) return null;
      if (!response.ok) throw Error("Room service unavailable");
      const data = await response.json();
      if (!data || typeof data !== "object" || Array.isArray(data)) throw Error("Bad room response");
      if (create) return data;
      // Protobuf JSON may omit an empty repeated field.
      if (Object.keys(data).length === 0) return null;
      if (!Array.isArray(data.rooms) || data.rooms.length > 1) throw Error("Bad room list");
      if (data.rooms.length === 0) return null;
      if (!data.rooms[0]) throw Error("Bad room entry");
      return data.rooms[0];
    }
    function verify(record) {
      if (!record || record.name !== roomName || !record.sid || typeof record.sid !== "string" ||
          (record.maxParticipants ?? record.max_participants) !== KOVE_VOICE_LIMIT ||
          (Object.hasOwn(record,"maxParticipants") && record.maxParticipants !== KOVE_VOICE_LIMIT) ||
          (Object.hasOwn(record,"max_participants") && record.max_participants !== KOVE_VOICE_LIMIT) ||
          record.activeRecording || record.active_recording) throw Error("Unverified room");
    }
    let current = await service(false);
    if (!current) {
      const created = await service(true);
      if (created) verify(created);
      current = await service(false);
      if (created && created.sid !== current?.sid) throw Error("Room changed");
    }
    verify(current);
    const count = current.numParticipants ?? current.num_participants ?? 0;
    if (!Number.isSafeInteger(count) || count < 0) throw Error("Invalid occupancy");
    if (count >= KOVE_VOICE_LIMIT) return fail("This voice room is full.", 409);

    // The SFU enforces the limit under concurrent joins. The signed config also caps
    // automatic recreation if the room closes between the final check and connection.
    const identity = await sign(["participant",roomName,actor,peer.toLowerCase()].join("\u0000"));
    const token = await tokenFor({
      sub:identity, name:label || "Guest",
      video:{room:roomName, roomJoin:true, canSubscribe:true, canPublish:true,
        canPublishSources:["microphone"], canPublishData:false, canUpdateOwnMetadata:false},
      roomConfig:{...KOVE_ROOM_DEFAULTS}
    }, 90);
    return send({url,token,capacity:KOVE_VOICE_LIMIT});
  } catch {
    return fail("Group voice could not verify this room. Please retry.", 503);
  }
}
