// Private deployment behind the managed identity gateway ONLY. Never accept these headers on a direct, public Worker.
const SEP = ":" + "//";
const LIVEKIT_CSP_WSS = "wss" + SEP + "*.livekit.cloud";
const LIVEKIT_CSP_HTTPS = "https" + SEP + "*.livekit.cloud";
const TURN_API_BASE = "https" + SEP + "rtc.live.cloudflare.com/v1/turn/keys/";

const common = {
  "Cache-Control":"private, no-store",
  "Content-Security-Policy":`default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src blob:; connect-src 'self' ${LIVEKIT_CSP_HTTPS} ${LIVEKIT_CSP_WSS}; frame-src blob:; base-uri 'none'; form-action 'none'; object-src 'none'`,
  "Permissions-Policy":"camera=(), geolocation=(), microphone=(self)",
  "Referrer-Policy":"no-referrer", "X-Content-Type-Options":"nosniff"
};
function send(value, status=200) { return Response.json(value,{status,headers:common}); }
function fail(message,status=400) {return send({error:message},status)}
function clean(v,n) {
  if(typeof v!=="string" || v.length>n) return "";
  return v.replace(/[\x00-\x1F\x7F\u202A-\u202E\u2066-\u2069]/g," ").trim();
}

function containsDangerousScheme(text) {
  if (typeof text !== "string") return false;
  const compact = text.replace(/[\s\u0000-\u001f]+/g, "").toLowerCase();
  return /(?:^|[^a-z0-9])(?:javascript|vbscript|data|file):/i.test(compact);
}

function isPrivateOrReservedIpv4Octets(o) {
  if (!Array.isArray(o) || o.length !== 4 || o.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = o;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 192 && b === 0) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;
  return false;
}

function parseIpv4Literal(host) {
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return null;
  const parts = host.split(".").map(x => Number(x));
  return parts.every(n => n >= 0 && n <= 255) ? parts : [0, 0, 0, 0];
}

function isPrivateOrReservedIpv6(rawHost) {
  const h = rawHost.replace(/^\[|\]$/g, "").toLowerCase();
  if (!h.includes(":")) return false;
  if (h === "::" || h === "::1" || h.startsWith("0:0:0:0:0:0:0:1") || h.startsWith("0000:0000:0000:0000:0000:0000:0000:0001")) return true;
  if (/^f[cd][0-9a-f]{2}:/.test(h) || /^f[cd]/.test(h.split(":")[0])) return true;
  if (/^fe[89ab][0-9a-f]:/.test(h)) return true;
  if (/^ff[0-9a-f]{2}:/.test(h)) return true;
  const v4Tail = h.match(/:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (v4Tail) {
    const oct = parseIpv4Literal(v4Tail[1]);
    if (!oct || isPrivateOrReservedIpv4Octets(oct)) return true;
  }
  if (h.startsWith("::ffff:")) {
    const rest = h.slice(7);
    const hexMatch = rest.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (hexMatch) {
      const hi = parseInt(hexMatch[1], 16), lo = parseInt(hexMatch[2], 16);
      if (isPrivateOrReservedIpv4Octets([(hi >> 8) & 255, hi & 255, (lo >> 8) & 255, lo & 255])) return true;
    }
  }
  return false;
}

function validateSafeExternalHttpsUrl(rawUrl) {
  if (typeof rawUrl !== "string" || rawUrl.length < 9 || rawUrl.length > 2048) {
    return { ok: false, error: "Invalid URL length." };
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, error: "Malformed URL." };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, error: "Only https URLs are permitted." };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: "Embedded URL credentials are forbidden." };
  }
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".home.arpa")) {
    return { ok: false, error: "Loopback and internal hostnames are blocked." };
  }
  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(host)) {
    return { ok: false, error: "Integer/hex IP encodings are blocked." };
  }
  const v4 = parseIpv4Literal(host);
  if (v4) {
    if (isPrivateOrReservedIpv4Octets(v4)) {
      return { ok: false, error: "Private, loopback, CGNAT, and metadata IPv4 ranges are blocked." };
    }
    return { ok: true, url: parsed.toString() };
  }
  if (host.includes(":") || rawUrl.includes("[")) {
    if (isPrivateOrReservedIpv6(host)) {
      return { ok: false, error: "Private, loopback, and link-local IPv6 ranges are blocked." };
    }
    return { ok: true, url: parsed.toString() };
  }
  if (!host.includes(".")) {
    return { ok: false, error: "Unqualified single-label internal hostnames are blocked." };
  }
  return { ok: true, url: parsed.toString() };
}

const ISOLATE_CAP_BYTES = crypto.getRandomValues(new Uint8Array(32));
function b64uFromBytes(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
async function capHmacKey(env) {
  const raw = typeof env?.THEATER_CAP_SECRET === "string" && env.THEATER_CAP_SECRET.length >= 16
    ? new TextEncoder().encode(env.THEATER_CAP_SECRET)
    : ISOLATE_CAP_BYTES;
  return crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
}
function constantTimeEq(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
async function issueTheaterCapability(env, { room, actor, role = "host", now = Date.now(), ttlMs = 3600000 }) {
  const nonce = b64uFromBytes(crypto.getRandomValues(new Uint8Array(12)));
  const exp = now + ttlMs;
  const payload = b64uFromBytes(new TextEncoder().encode(JSON.stringify({ r: room, a: actor, role, exp, n: nonce })));
  const key = await capHmacKey(env);
  const sig = b64uFromBytes(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("kove-cap-v1." + payload)));
  return payload + "." + sig;
}
async function verifyTheaterCapability(env, token, { room, actor, requiredRole = null, now = Date.now() }) {
  if (typeof token !== "string" || !token.includes(".") || token.length > 512) return null;
  const [payload, sig] = token.split(".", 2);
  const key = await capHmacKey(env);
  const expectedSig = b64uFromBytes(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("kove-cap-v1." + payload)));
  if (!constantTimeEq(sig, expectedSig)) return null;
  try {
    const padded = payload.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((payload.length + 3) % 4);
    const claims = JSON.parse(atob(padded));
    if (!claims || claims.r !== room || claims.a !== actor || typeof claims.exp !== "number" || claims.exp < now) return null;
    if (!["host", "guest"].includes(claims.role)) return null;
    if (requiredRole && claims.role !== requiredRole) return null;
    return claims;
  } catch {
    return null;
  }
}

const uuid=v=>typeof v==="string" && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(v);
const enabled=env=>Boolean(env.TURN_KEY_ID && env.TURN_KEY_API_TOKEN);
const validCandidate=c=>typeof c==="string" && /^candidate:\S+ \d+ (?:udp|tcp) \d+ \S+ \d+ typ relay(?: |$)/i.test(c) && !/[\r\n]|\s+r(?:addr|port)\s+/i.test(c);
function safeSignal(data) {
  if(!data||typeof data!=="object"||Object.keys(data).length!==1)return false;
  if(data.candidate) return validCandidate(data.candidate.candidate);
  const s=data.description;
  return s && ["offer","answer"].includes(s.type) && typeof s.sdp==="string" && s.sdp.startsWith("v=0") &&
    !/m=(?:video|application)\s/i.test(s.sdp) && !/(?:^|[\r\n])\s*a=candidate:/i.test(s.sdp);
}
async function turns(env) {
  if(!enabled(env))return fail("Voice needs a private TURN relay.",503);
  const res=await fetch(TURN_API_BASE+encodeURIComponent(env.TURN_KEY_ID)+"/credentials/generate-ice-servers",{
    method:"POST",headers:{"Authorization":"Bearer "+env.TURN_KEY_API_TOKEN,"Content-Type":"application/json"},body:JSON.stringify({ttl:3600}),signal:AbortSignal.timeout(6500)
  });
  if(!res.ok)return fail("Voice relay unavailable.",503);
  const items=(await res.json()).iceServers||[];
  const iceServers=items.map(v=>({urls:[].concat(v.urls||[]).filter(s=>/^turns?:turn\.cloudflare\.com:/i.test(s)),username:v.username,credential:v.credential})).filter(v=>v.urls.length&&v.username&&v.credential);
  return iceServers.length?send({iceServers}):fail("No usable relay.",503);
}
async function limitedBody(req) {
  if(!req.body)return null;
  const r=req.body.getReader(),decoder=new TextDecoder();let size=0,s="";
  while(true) {
    const {done,value}=await r.read();if(done)break;
    if((size+=value.byteLength)>30000){await r.cancel();return null}
    s+=decoder.decode(value,{stream:true});
  }
  try{return JSON.parse(s+decoder.decode())}catch{return null}
}
async function handle(req,env) {
  const url=new URL(req.url),path=url.pathname;
  const principal=req.headers.get("oai-authenticated-user-id");
  if(!principal)return fail("Sign in to open this private space.",401);
  if(req.method==="GET"&&Object.hasOwn(files,path)){
    const type=path==="/"?"text/html":path.endsWith(".svg")?"image/svg+xml":path.endsWith(".css")?"text/css":"text/javascript";
    return new Response(files[path],{headers:{...common,"Content-Type":type+"; charset=utf-8"}});
  }
  if(path==="/api/link-check"){
    if(req.method!=="POST")return fail("Use POST.",405);
    if(req.headers.get("origin")!==url.origin||req.headers.get("x-kove")!=="1"||!/^application\/json(?:\s*;|$)/i.test(req.headers.get("content-type")||""))return fail("Request outside this room.",403);
    const body=await limitedBody(req);
    const verdict=validateSafeExternalHttpsUrl(body?.url);
    return verdict.ok?send({ok:true,url:verdict.url}):fail(verdict.error,400);
  }
  if(path!=="/api/room")return fail("Unknown resource.",404);
  if(req.method!=="POST")return fail("Use POST.",405);
  if(req.headers.get("origin")!==url.origin||req.headers.get("x-kove")!=="1"||!/^application\/json(?:\s*;|$)/i.test(req.headers.get("content-type")||""))return fail("Request outside this room.",403);
  const v=await limitedBody(req);
  if(!v||!["lounge","theater","reading"].includes(v.room))return fail("Choose a valid room.");
  const {room,action,peer,to}=v, name=clean(v.name,24)||"Guest", time=Date.now();
  const digest=await crypto.subtle.digest("SHA-256",new TextEncoder().encode("kove-stage/"+principal));
  const actor=Array.from(new Uint8Array(digest)).map(b=>b.toString(16).padStart(2,"0")).join("");
  if(!env.DB)return fail("Room storage is offline.",503);
  const db=env.DB, q=(sql,...params)=>db.prepare(sql).bind(...params);
  if(action==="state"){
    const channel=v.chatRoom??room;if(!["lounge","theater","reading"].includes(channel))return fail("Unknown channel.");
    const [msg,list,clock,seen,hostRow]=await db.batch([
      q("SELECT id,nick,body,stamp,actor=? AS mine FROM events WHERE room=? AND kind='chat' ORDER BY id DESC LIMIT 60",actor,channel),
      q("SELECT id,nick,body,actor=? AS mine FROM events WHERE room=? AND kind='item' ORDER BY id LIMIT 40",actor,room),
      q("SELECT id,body,stamp,nick FROM events WHERE room=? AND kind='clock' ORDER BY id DESC LIMIT 1",room),
      q("SELECT nick FROM peers WHERE room=? AND stamp>?",room,time-16000),
      q("SELECT actor,stamp FROM events WHERE room='theater' AND kind='host_lock' ORDER BY id DESC LIMIT 1")
    ]);
    const c=clock.results[0];
    const activeHost=hostRow.results[0] && (time - hostRow.results[0].stamp < 7200000) ? hostRow.results[0].actor : null;
    const role=(!activeHost || activeHost===actor) ? "host" : "guest";
    const theaterCapability=room==="theater" ? await issueTheaterCapability(env,{room,actor,role,now:time}) : undefined;
    return send({messages:msg.results.reverse(),queue:list.results,clock:c?{...JSON.parse(c.body),id:c.id,stamp:c.stamp,nick:c.nick}:null,peers:seen.results,voice:groupEnabled(env)||(!env.LIVEKIT_ENABLED&&enabled(env)),voiceMode:groupEnabled(env)?"group":(!env.LIVEKIT_ENABLED&&enabled(env)?"small":"off"),theaterRole:room==="theater"?role:undefined,theaterCapability,now:time});
  }
  const limit=({chat:35,add:20,remove:40,clear:5,clock:90,claim_host:10,release_host:10,conference:6,turn:6,voice:180,signal:400,leave:30})[action];
  if(!Number.isInteger(limit))return fail("Unknown action.");
  const count=await q("INSERT INTO limits VALUES(?,?,1) ON CONFLICT(bucket) DO UPDATE SET hits=CASE WHEN excluded.stamp-limits.stamp>=60000 THEN 1 ELSE hits+1 END, stamp=CASE WHEN excluded.stamp-limits.stamp>=60000 THEN excluded.stamp ELSE limits.stamp END RETURNING hits",actor+":"+action,time).first();
  if(count.hits>limit)return fail("Too many requests. Try again in a minute.",429);
  if(action==="claim_host"){
    if(room!=="theater")return fail("Host capability applies to theater only.");
    const existing=await q("SELECT actor,stamp FROM events WHERE room='theater' AND kind='host_lock' ORDER BY id DESC LIMIT 1").first();
    if(existing && existing.actor!==actor && (time - existing.stamp < 7200000))return fail("Another host controls this screening.",403);
    await db.batch([q("DELETE FROM events WHERE room='theater' AND kind='host_lock'"),q("INSERT INTO events(room,kind,actor,nick,body,stamp) VALUES('theater','host_lock',?,?,?,?)",actor,name,"locked",time)]);
    const cap=await issueTheaterCapability(env,{room:"theater",actor,role:"host",now:time});
    return send({ok:true,role:"host",theaterCapability:cap});
  }
  if(action==="release_host"){
    if(room!=="theater")return fail("Host capability applies to theater only.");
    const out=await q("DELETE FROM events WHERE room='theater' AND kind='host_lock' AND actor=?",actor).run();
    return out.meta.changes?send({ok:true}):fail("Only the active host can release screening lock.",403);
  }
  if(action==="conference")return conference(env,{room,actor,name,peer});
  if(env.LIVEKIT_ENABLED&&["turn","voice","signal"].includes(action))return fail("Small rooms are disabled.",503);
  if(action==="turn")return turns(env);
  if(action==="chat"||action==="add"){
    const item=action==="add",kind=item?"item":"chat",body=clean(v.body,item?100:800);
    if(!body)return fail("Enter a shorter, nonempty "+(item?"title.":"message."));
    if(containsDangerousScheme(body))return fail("Unsafe URI scheme blocked.",400);
    if(item && room==="theater"){
      const lockRow=await q("SELECT actor,stamp FROM events WHERE room='theater' AND kind='host_lock' ORDER BY id DESC LIMIT 1").first();
      const locked=Boolean(lockRow && (time - lockRow.stamp < 7200000));
      if(locked || v.capability!==undefined || env.REQUIRE_THEATER_CAP==="true"){
        const claims=await verifyTheaterCapability(env,v.capability,{room:"theater",actor,requiredRole:"host",now:time});
        if(!claims)return fail("Valid theater host capability token required.",403);
      }
    }
    const op=q("INSERT INTO events(room,kind,actor,nick,body,stamp) SELECT ?,?,?,?,?,? WHERE ?='chat' OR (SELECT COUNT(*) FROM events WHERE room=? AND kind='item')<40",room,kind,actor,name,body,time,kind,room);
    const [wrote]=await db.batch([op,q("DELETE FROM events WHERE room=? AND kind='chat' AND id NOT IN (SELECT id FROM events WHERE room=? AND kind='chat' ORDER BY id DESC LIMIT 60)",room,room)]);
    return wrote.meta.changes?send({ok:true}):fail("The lineup is full.",409);
  }
  if(action==="clear"){
    await q("DELETE FROM events WHERE room=? AND actor=? AND kind='chat'",room,actor).run();return send({ok:true});
  }
  if(action==="remove"){
    if(!Number.isSafeInteger(v.id))return fail("Invalid item.");
    const out=await q("DELETE FROM events WHERE id=? AND actor=? AND room=? AND kind IN ('item','chat')",v.id,actor,room).run();
    return out.meta.changes?send({ok:true}):fail("You can only remove your own posts.",403);
  }
  if(action==="clock"){
    const {position,playing,key}=v;
    if(room!=="theater"||typeof playing!=="boolean"||!Number.isFinite(position)||position<0||position>86400||typeof key!=="string"||!/^[a-f0-9]{64}$/.test(key))return fail("Invalid playback state.");
    const lockRow=await q("SELECT actor,stamp FROM events WHERE room='theater' AND kind='host_lock' ORDER BY id DESC LIMIT 1").first();
    const locked=Boolean(lockRow && (time - lockRow.stamp < 7200000));
    if(locked || v.capability!==undefined || env.REQUIRE_THEATER_CAP==="true"){
      const claims=await verifyTheaterCapability(env,v.capability,{room:"theater",actor,requiredRole:"host",now:time});
      if(!claims)return fail("Valid theater host capability token required for clock sync.",403);
    }
    await db.batch([q("DELETE FROM events WHERE room=? AND kind='clock'",room),q("INSERT INTO events(room,kind,actor,nick,body,stamp) VALUES(?,'clock',?,?,?,?)",room,actor,name,JSON.stringify({position,playing,key}),time)]);
    return send({ok:true});
  }
  if(!uuid(peer))return fail("Invalid peer.");
  if(action==="leave"){
    await db.batch([q("DELETE FROM signals WHERE room=? AND (sender=? OR receiver=?) AND EXISTS (SELECT 1 FROM peers WHERE peer=? AND actor=?)",room,peer,peer,peer,actor),q("DELETE FROM peers WHERE peer=? AND actor=? AND room=?",peer,actor,room)]);
    return send({ok:true});
  }
  if(!enabled(env))return fail("Voice needs a private TURN relay.",503);
  if(action==="voice"){
    const [, ,joined,others,inbox]=await db.batch([
      q("DELETE FROM signals WHERE stamp<? OR sender NOT IN(SELECT peer FROM peers WHERE stamp>=?) OR receiver NOT IN(SELECT peer FROM peers WHERE stamp>=?)",time-30000,time-16000,time-16000),q("DELETE FROM peers WHERE stamp<?",time-16000),
      q("INSERT INTO peers(peer,actor,room,nick,stamp) SELECT ?,?,?,?,? WHERE EXISTS(SELECT 1 FROM peers WHERE peer=? AND actor=? AND room=?) OR (SELECT COUNT(*) FROM peers WHERE room=?)<4 ON CONFLICT(peer) DO UPDATE SET stamp=excluded.stamp,nick=excluded.nick WHERE peers.actor=excluded.actor AND peers.room=excluded.room",peer,actor,room,name,time,peer,actor,room,room),
      q("SELECT peer,nick AS name FROM peers WHERE room=? AND peer!=?",room,peer),
      q("SELECT id,sender AS src,body FROM signals WHERE room=? AND receiver=? AND EXISTS (SELECT 1 FROM peers WHERE peer=? AND actor=? AND room=?) ORDER BY id LIMIT 80",room,peer,peer,actor,room),
      q("DELETE FROM signals WHERE id IN (SELECT id FROM signals WHERE room=? AND receiver=? AND EXISTS (SELECT 1 FROM peers WHERE peer=? AND actor=? AND room=?) ORDER BY id LIMIT 80)",room,peer,peer,actor,room)
    ]);
    if(!joined.meta.changes)return fail("Voice room full or session expired.",409);
    return send({peers:others.results,signals:inbox.results.map(row=>({from:row.src,data:JSON.parse(row.body)}))});
  }
  if(action==="signal"){
    if(!uuid(to)||to===peer||!safeSignal(v.data)||JSON.stringify(v.data).length>24000)return fail("Relay-only voice required.");
    const ret=await q("INSERT INTO signals(room,sender,receiver,body,stamp) SELECT ?,?,?,?,? WHERE EXISTS(SELECT 1 FROM peers WHERE actor=? AND peer=? AND room=? AND stamp>?) AND EXISTS(SELECT 1 FROM peers WHERE peer=? AND room=? AND stamp>?)",room,peer,to,JSON.stringify(v.data),time,actor,peer,room,time-16000,to,room,time-16000).run();
    return ret.meta.changes?send({ok:true}):fail("Voice session expired.",403);
  }
  return fail("Unsupported request.");
}
export { validateSafeExternalHttpsUrl, containsDangerousScheme, issueTheaterCapability, verifyTheaterCapability };
export default {async fetch(req,env){try{return await handle(req,env)}catch{return fail("Room connection interrupted. Please retry.",503)}}};
