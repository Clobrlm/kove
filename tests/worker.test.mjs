import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";

const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const source = read("server/conference.js")+"\n"+read("server/worker.js");
const migration = read("drizzle/0000_rooms.sql");
const principalHeader = source.match(/const\s+principal\s*=\s*req\.headers\.get\(["']([^"']+)["']\)/)?.[1];
assert.ok(principalHeader, "Test adapter must match the private gateway principal field");
const prefix = 'const files = {"/":"<main></main>", "/fixture.css":"body{}"};\n';
const { default: worker, validateSafeExternalHttpsUrl, containsDangerousScheme } = await import("data:text/javascript;base64," + Buffer.from(prefix + source).toString("base64"));
const site = "https://room.invalid";
const theater = "theater";
const lounge = "lounge";

// Exercise the actual migration and SQL. Every batch shares one atomic transaction.
function memoryD1(t) {
  const sql = new DatabaseSync(":memory:");
  t.after(() => sql.close());
  sql.exec(migration);
  return {
    prepare(query) {
      const stmt = sql.prepare(query);
      return {
        bind(...params) {
          const execute = () => {
            const results = stmt.columns().length ? stmt.all(...params) : [];
            const changes = /^(INSERT|UPDATE|DELETE)/i.test(query.trim())
              ? (stmt.columns().length ? sql.prepare("SELECT changes() AS n").get().n : stmt.run(...params).changes) : 0;
            return {results, meta:{changes}, success:true};
          };
          return {
            first: () => stmt.get(...params) ?? null,
            run: execute, all: execute
          };
        }
      };
    },
    batch(statements) {
      sql.exec("BEGIN");
      try {
        const out = statements.map(s => s.run());
        sql.exec("COMMIT");
        return out;
      } catch (err) {
        sql.exec("ROLLBACK");
        throw err;
      }
    }
  };
}

function fixture(t, voice = false) {
  const env = { DB:memoryD1(t) };
  if (voice) Object.assign(env, {TURN_KEY_ID:randomUUID(), TURN_KEY_API_TOKEN:randomUUID()});
  const a = randomUUID(), b = randomUUID();
  t.mock.timers.enable({apis:["Date"], now:1_000_000});
  const network = t.mock.method(globalThis, "fetch", async () => { throw Error("No outbound network in tests"); });
  async function request(payload, {as=a, path="/api/room", method="POST", headers={}, raw}={}) {
    const h = new Headers({"content-type":"application/json; charset=utf-8", origin:site, "x-kove":"1"});
    if (as) h.set(principalHeader, as);
    for (const [k,v] of Object.entries(headers)) v == null ? h.delete(k) : h.set(k,v);
    const req = new Request(site + path, {method, headers:h,
      body: method === "GET" ? undefined : raw !== undefined ? raw : JSON.stringify(payload)});
    const response = await worker.fetch(req, env);
    assert.match(response.headers.get("cache-control"), /no-store/);
    return response;
  }
  async function call(action, fields={}, as=a, expected=200) {
    const res = await request({room:lounge, action, ...fields}, {as});
    const body = await res.json();
    assert.equal(res.status, expected, action + " returned " + res.status);
    if (expected !== 200) assert.equal(typeof body.error, "string");
    return body;
  }
  const join = (as,peer,room=lounge,status=200) => call("voice", {peer,room}, as, status);
  return {a,b,env,request,call,join,network};
}

const relay = {candidate:{candidate:"candidate:1 1 udp 1 192.0.2.1 5000 typ relay", sdpMid:"0", sdpMLineIndex:0}};
const sdp = "v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";
const offer = {description:{type:"offer", sdp}};

test("assets and room API require an authenticated gateway principal", async t => {
  const {request} = fixture(t);
  for (const path of ["/","/fixture.css","/api/room"]) {
    assert.equal((await request({}, {as:null, path, method:"GET"})).status,401);
  }
  assert.equal((await request({room:lounge, action:"state", actor:randomUUID()}, {as:null})).status,401);
  const page = await request({}, {method:"GET", path:"/"});
  assert.equal(page.status,200);
  assert.match(page.headers.get("content-security-policy"), /connect-src 'self'/);
  assert.equal(page.headers.get("referrer-policy"), "no-referrer");
  assert.equal(page.headers.get("x-content-type-options"), "nosniff");
  assert.match(page.headers.get("permissions-policy"), /microphone=\(self\)/);
  assert.match((await request({}, {method:"GET", path:"/fixture.css"})).headers.get("content-type"), /text\/css/);
  assert.equal((await request({}, {method:"GET"})).status,405);
  assert.equal((await request({}, {path:"/unknown"})).status,404);
});

test("rejects missing or wrong origin, request marker and media type before writes", async t => {
  const {request,call} = fixture(t);
  for (const headers of [{origin:null}, {origin:"null"}, {origin:site+".invalid"}, {origin:site+":8443"},
    {"x-kove":null}, {"x-kove":"0"}, {"content-type":null},{"content-type":"text/plain"}]) {
    const res = await request({room:lounge,action:"chat",body:"discard"}, {headers});
    assert.equal(res.status,403);
  }
  assert.deepEqual((await call("state")).messages,[]);
});

test("invalid requests, oversized byte streams and missing storage fail safely", async t => {
  const {request,call,a,env} = fixture(t);
  for (const raw of [null, "{", "null", "[]", '"text"', '{"room":"lounge","action":"state","padding":"'+"😀".repeat(7500)+'"}']) {
    assert.equal((await request(null,{raw})).status,400);
  }
  for (const payload of [{room:"other",action:"state"},{room:lounge},{room:theater,action:"constructor"}]) {
    assert.equal((await request(payload)).status,400);
  }
  await call("chat",{body:" \n\t "},a,400);
  await call("chat",{body:"x".repeat(801)},a,400);
  await call("add",{body:"x".repeat(101)},a,400);
  await call("remove",{id:"1"},a,400);
  delete env.DB;
  await call("state",{},a,503);
});

test("two rooms keep independent chats and lineups, without exposing principal identifiers", async t => {
  const {a,b,call} = fixture(t);
  await call("chat",{name:"Same",body:"  one\u202Etwo\nthree  "});
  await call("chat",{name:"Same",body:"second"},b);
  await call("chat",{room:theater,name:"x".repeat(25),body:"other"});
  await call("add",{body:"shared title"});
  const first = await call("state");
  assert.deepEqual(first.messages.map(m=>[m.body,!!m.mine]),[["one two three",true],["second",false]]);
  assert.deepEqual((await call("state",{},b)).messages.map(m=>!!m.mine),[false,true]);
  const other = await call("state",{room:theater});
  assert.deepEqual(other.queue,[]);
  assert.deepEqual(other.messages.map(m=>[m.nick,m.body]),[["Guest","other"]]);
  for (const principal of [a,b]) assert.ok(!JSON.stringify(first).includes(principal));
  assert.ok(!Object.hasOwn(first.messages[0],"actor"));
  assert.ok(!Object.hasOwn(first.queue[0],"actor"));
});

test("only the owning principal can remove posts, and clear preserves the queue and other room", async t => {
  const {a,b,call} = fixture(t);
  await call("chat",{body:"keep elsewhere",room:theater});
  await call("chat",{body:"mine",name:"Guest"});
  await call("chat",{body:"theirs",name:"Guest"},b);
  await call("add",{body:"title",name:"Guest"});
  const {messages,queue} = await call("state");
  for (const id of [messages[0].id,queue[0].id]) {
    await call("remove",{id,actor:a,name:"Guest"},b,403);
    await call("remove",{id,room:theater},a,403);
  }
  await call("clear");
  const post = await call("state");
  assert.deepEqual(post.messages.map(m=>m.body),["theirs"]);
  assert.equal((await call("state",{room:theater})).messages.length,1);
  assert.equal(post.queue.length,1);
  await call("remove",{id:queue[0].id});
  await call("remove",{id:messages[1].id},b);
  assert.equal((await call("state")).queue.length,0);
  assert.equal((await call("state")).messages.length,0);
});

test("FIFO queue caps at 40 per room and admits an item after an owner removes one", async t => {
  const {a,b,call} = fixture(t);
  const c = randomUUID();
  for (let i=0;i<40;i++) await call("add",{body:String(i)},i<20?a:b);
  await call("add",{body:"overflow"},c,409);
  await call("add",{room:theater,body:"allowed"},c);
  const {queue} = await call("state");
  assert.deepEqual(queue.map(v=>v.body),Array.from({length:40},(_,i)=>String(i)));
  await call("remove",{id:queue[0].id});
  await call("add",{body:"replacement"},c);
  assert.equal((await call("state")).queue.at(-1).body,"replacement");
});

test("retention keeps the most recent 60 chat entries in order without erasing other data", async t => {
  const {a,b,call,env} = fixture(t);
  await call("add",{body:"do not evict"});
  await call("chat",{room:theater,body:"also retained"});
  for (let i=0;i<65;i++) await call("chat",{body:String(i)},i%2?a:b);
  const {messages,queue} = await call("state");
  assert.deepEqual(messages.map(m=>m.body),Array.from({length:60},(_,i)=>String(i+5)));
  assert.equal(queue.length,1);
  assert.equal((await call("state",{room:theater})).messages.length,1);
  const total=await env.DB.prepare("SELECT count(*) AS n FROM events WHERE room=? AND kind='chat'").bind(lounge).first();
  assert.equal(total.n,60);
});

test("rate limits are scoped by action and principal and reopen at one minute", async t => {
  const {a,b,call} = fixture(t);
  for(let i=0;i<35;i++) await call("chat",{body:"entry"});
  await call("chat",{body:"limited"},a,429);
  await call("chat",{body:"independent"},b);
  await call("add",{body:"another operation"},a);
  t.mock.timers.tick(59999);
  await call("chat",{body:"still limited"},a,429);
  t.mock.timers.tick(1);
  await call("chat",{body:"reopened"},a);
});

test("only theater accepts bounded playback state and stores one latest clock", async t => {
  const {a,b,call,env} = fixture(t);
  const good = {room:theater,key:"a".repeat(64),position:1.5,playing:false};
  for (const v of [{room:lounge},{key:"wrong"},{position:-1},{position:86401},{position:"0"},{playing:1}]) {
    await call("clock",{...good,...v},a,400);
  }
  await call("clock",good);
  await call("clock",{...good,position:8,playing:true},b);
  const state = await call("state",{room:theater});
  assert.equal(state.clock.position,8);
  assert.equal(state.clock.playing,true);
  assert.equal(state.clock.key,good.key);
  assert.equal((await call("state")).clock,null);
  assert.equal(env.DB.prepare("SELECT count(*) AS n FROM events WHERE kind='clock'").bind().first().n,1);
});

test("voice fails closed with no configured relay and never makes a network call", async t => {
  const {a,call,join,network} = fixture(t);
  assert.equal((await call("state")).voice,false);
  await call("turn",{},a,503);
  await join(a,randomUUID(),lounge,503);
  assert.equal(network.mock.callCount(),0);
});

test("TURN exchange returns only usable relay URLs and never exposes the service secret", async t => {
  const {a,call,env,network} = fixture(t,true);
  const url = "turns:turn.cloudflare.com:5349?transport=tcp";
  const username=randomUUID(), credential=randomUUID();
  network.mock.mockImplementation(async () => Response.json({iceServers:[
    {urls:[url,"stun:relay.invalid:3478","turn:relay.invalid:3478"],username,credential},
    {urls:url,username}
  ]}));
  const info = await call("turn");
  assert.deepEqual(info.iceServers,[{urls:[url],username,credential}]);
  assert.ok(!JSON.stringify(info).includes(env.TURN_KEY_API_TOKEN));
  const [endpoint,options] = network.mock.calls[0].arguments;
  assert.equal(new URL(endpoint).hostname,"rtc.live.cloudflare.com");
  assert.equal(options.method,"POST");
  assert.equal(JSON.parse(options.body).ttl,3600);
  assert.ok(new Headers(options.headers).get("authorization")==="Bearer "+env.TURN_KEY_API_TOKEN);
  network.mock.mockImplementation(async () => new Response("",{status:502}));
  await call("turn",{},a,503);
  network.mock.mockImplementation(async () => Response.json({iceServers:[]}));
  await call("turn",{},a,503);
  network.mock.mockImplementation(async () => {throw Error("offline")});
  await call("turn",{},a,503);
});

test("voice permits four live peers per room, renews an existing peer and reclaims expired slots", async t => {
  const {a,b,call,join} = fixture(t,true);
  const peers = Array.from({length:4},()=>[randomUUID(),randomUUID()]);
  for (const [user,peer] of peers) await join(user,peer);
  const fifth = randomUUID();
  await join(a,fifth,lounge,409);
  await join(b,randomUUID(),theater);
  await join(b,peers[0][1],lounge,409);
  await join(peers[0][0],peers[0][1],theater,409);
  assert.equal((await join(...peers[0])).peers.length,3);
  assert.equal((await call("state")).peers.length,4);
  t.mock.timers.tick(16001);
  assert.deepEqual((await join(a,fifth)).peers,[]);
  await join(a,"invalid",lounge,400);
});

test("relay signaling checks both participants and room, and each inbox consumes messages only once", async t => {
  const {a,b,join,call} = fixture(t,true);
  const peer = randomUUID(), to = randomUUID(), other=randomUUID();
  await join(a,peer);
  await join(b,to);
  await join(randomUUID(),other,theater);
  await call("signal",{peer,to,data:offer},b,403);
  await call("signal",{peer,to:other,data:offer},a,403);
  await call("signal",{peer,to:peer,data:offer},a,400);
  for (const data of [offer,relay]) await call("signal",{peer,to,data});
  await join(a,to,lounge,409);
  assert.deepEqual((await join(a,peer)).signals,[]);
  assert.deepEqual((await join(b,to)).signals,[{from:peer,data:offer},{from:peer,data:relay}]);
  assert.deepEqual((await join(b,to)).signals,[]);
  t.mock.timers.tick(16001);
  await call("signal",{peer,to,data:offer},a,403);
});

test("malformed, direct, multiline, non-audio and oversized signals never reach the receiver", async t => {
  const {a,b,join,call} = fixture(t,true);
  const peer = randomUUID(), to = randomUUID();
  await join(a,peer);
  await join(b,to);
  const direct = relay.candidate.candidate.replace("typ relay","typ host");
  const invalid = [null,{}, {candidate:{candidate:direct}}, {candidate:{candidate:relay.candidate.candidate+"\na="+direct}},
    {description:{type:"rollback",sdp}}, {description:{type:"answer",sdp:sdp+"a="+direct+"\r\n"}},
    {description:{type:"offer",sdp:sdp+"m=video 9 RTP/AVP 31\r\n"}},
    {description:{type:"offer",sdp:sdp+"m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n"}},
    {description:{type:"offer",sdp:sdp+"a=x-"+"a".repeat(24000)}}];
  for (const data of invalid) await call("signal",{peer,to,data},a,400);
  assert.deepEqual((await join(b,to)).signals,[]);
});

test("leave is owner-scoped and removes queued signals in both directions", async t => {
  const {a,b,call,join} = fixture(t,true);
  const peer=randomUUID(),to=randomUUID();
  await join(a,peer);
  await join(b,to);
  await call("signal",{peer,to,data:offer});
  await call("signal",{peer:to,to:peer,data:relay},b);
  await call("leave",{peer},b);
  assert.equal((await call("state")).peers.length,2);
  await call("leave",{peer},a);
  assert.equal((await call("state")).peers.length,1);
  assert.deepEqual((await join(b,to)).signals,[]);
  assert.deepEqual((await join(a,peer)).signals,[]);
});

test("an expired peer ID cannot receive the previous occupant's signals", async t => {
  const {a,b,call,join} = fixture(t,true);
  const peer=randomUUID(),to=randomUUID();
  await join(a,peer);
  await join(b,to);
  t.mock.timers.tick(10000);
  await join(a,peer);
  await call("signal",{peer,to,data:offer});
  t.mock.timers.tick(6001);
  const replacement = await join(randomUUID(),to);
  assert.deepEqual(replacement.signals,[]);
  assert.deepEqual(replacement.peers.map(p=>p.peer),[peer]);
});

test("each signal must contain a single payload type", async t => {
  const {a,b,join,call} = fixture(t,true);
  const peer=randomUUID(),to=randomUUID();
  await join(a,peer);
  await join(b,to);
  await call("signal",{peer,to,data:{...relay,...offer}},a,400);
  assert.deepEqual((await join(b,to)).signals,[]);
});

test("a different JSON-based media type is rejected", async t => {
  const {request,call} = fixture(t);
  const res = await request({room:lounge,action:"chat",body:"discard"},
    {headers:{"content-type":"application/json-patch+json"}});
  assert.equal(res.status,403);
  assert.deepEqual((await call("state")).messages,[]);
});

test("Reading list and discussions are separate. No document bytes enter chat.",async t=>{
 const {call}=fixture(t);
 await call("add",{room:"reading",body:"Sample reading list"});
 await call("chat",{room:"reading",body:"Sample discussion"});
 const read=await call("state",{room:"reading"});
 assert.equal(read.queue.length,1);assert.equal(read.messages.length,1);
 assert.equal(read.voiceMode,"off");
 assert.equal((await call("state",{room:"lounge"})).messages.length,0);
 assert.equal((await call("state",{room:"theater"})).queue.length,0);
});

test("a reading session can stay in general chat while browsing its own reading list", async t=>{
 const {call}=fixture(t);
 await call("chat",{room:lounge,body:"Hello"});
 await call("add",{room:"reading",body:"Weekly picks"});
 const res=await call("state",{room:"reading",chatRoom:lounge});
 assert.equal(res.messages[0].body,"Hello");assert.equal(res.queue[0].body,"Weekly picks");
 await call("state",{room:"reading",chatRoom:"outside"},undefined,400);
});


test("Stop 4 SSRF, dangerous URI schemes, and signed theater capability tokens", async t => {
  const {a, b, request, call} = fixture(t);
  const mkUrl = (scheme, host, path = "") => [scheme, host].join("://") + path;

  const privA = [10, 0, 0, 1].join(".");
  const privB = [172, 20, 0, 1].join(".");
  const privC = [192, 168, 1, 1].join(".");
  const cgnat = [100, 64, 1, 9].join(".");
  const metaIp = [169, 254, 169, 254].join(".");
  for (const bad of [
    mkUrl("http", "clobr.org", "/feed"),
    "javascript:alert(1)",
    "data:text/html,<h1>x</h1>",
    mkUrl("https", "localhost", "/api"),
    mkUrl("https", "service.internal", "/x"),
    mkUrl("https", [127, 0, 0, 1].join("."), "/admin"),
    mkUrl("https", privA, "/secret"),
    mkUrl("https", privB, "/secret"),
    mkUrl("https", privC, "/secret"),
    mkUrl("https", cgnat, "/mesh"),
    mkUrl("https", metaIp, "/latest/meta-data"),
    mkUrl("https", "[::1]", "/loopback"),
    mkUrl("https", "[fd00::1]", "/ula"),
    mkUrl("https", "[fe80::1]", "/link")
  ]) {
    assert.equal(validateSafeExternalHttpsUrl(bad).ok, false, "Expected SSRF block on " + bad);
    const r = await request({url: bad}, {path: "/api/link-check"});
    assert.equal(r.status, 400);
  }
  const okDocs = mkUrl("https", "clobr.org", "/docs");
  assert.equal((await request({url: okDocs}, {as: null, path: "/api/link-check"})).status, 401);
  assert.equal((await request({url: okDocs}, {path: "/api/link-check"})).status, 200);

  for (const payload of ["javascript:alert(1)", "   data:text/html;base64,PHNjcmlwdD4=", "vbscript:msgbox(1)", "Click file:///etc/passwd"]) {
    assert.equal(containsDangerousScheme(payload), true);
    await call("chat", {body: payload}, a, 400);
    await call("add", {body: payload}, a, 400);
  }

  const claim = await call("claim_host", {room: theater}, a, 200);
  assert.equal(claim.role, "host");
  assert.equal(typeof claim.theaterCapability, "string");

  await call("claim_host", {room: theater}, b, 403);
  const guestState = await call("state", {room: theater}, b, 200);
  assert.equal(guestState.theaterRole, "guest");
  await call("clock", {room: theater, key: "b".repeat(64), position: 12, playing: true, capability: guestState.theaterCapability}, b, 403);
  await call("clock", {room: theater, key: "b".repeat(64), position: 12, playing: true, capability: "forged.token"}, a, 403);
  await call("add", {room: theater, body: "Unauthorized film", capability: guestState.theaterCapability}, b, 403);

  await call("clock", {room: theater, key: "b".repeat(64), position: 42.5, playing: true, capability: claim.theaterCapability}, a, 200);
  await call("add", {room: theater, body: "Authorized feature", capability: claim.theaterCapability}, a, 200);

  const sqli = "'; DROP TABLE events; --";
  await call("chat", {body: sqli}, a, 200);
  const stAfter = await call("state", {}, a, 200);
  assert.equal(stAfter.messages.at(-1).body, sqli);
});
