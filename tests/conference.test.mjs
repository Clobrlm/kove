import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomBytes, randomUUID, webcrypto } from "node:crypto";

const source = readFileSync(new URL("../server/conference.js", import.meta.url), "utf8");
// The local module receives only synthetic credentials and a closed network stub.
const wrapper = `
  const send = (body,status=200)=>Response.json(body,{status});
  const fail = (error,status)=>send({error},status);
  let handler;
  const fetch = (...args) => handler(...args);
  function stub(f) { handler = f; }
  export {groupEnabled,conference,stub};
`;
const mod = await import("data:text/javascript;base64," + Buffer.from(source + wrapper).toString("base64"));
const fixture = () => ({
  LIVEKIT_ENABLED:"true",
  LIVEKIT_URL:"wss://" + randomUUID() + ".livekit.cloud",
  LIVEKIT_API_KEY:randomBytes(16).toString("hex"),
  LIVEKIT_API_SECRET:randomBytes(36).toString("base64url")
});
const person = () => ({room:"lounge",actor:randomBytes(32).toString("hex"),name:"Guest 🌠",peer:randomUUID()});
const room = (extra={}) => ({name:"kove-lounge",sid:randomUUID(),maxParticipants:77,numParticipants:0,...extra});
const listed = item => Response.json({rooms:item?[item]:[]});

function provider(t, callback) {
  const calls = [];
  mod.stub(async (url,options) => {
    const item = {url,options,body:JSON.parse(options.body)};
    calls.push(item);
    return callback(item,calls.length);
  });
  t.after(()=>mod.stub(()=>{throw Error("No network")}));
  return calls;
}

async function claims(jwt, env, lifespan) {
  const [head, body, sig, extra] = jwt.split(".");
  assert.equal(extra,undefined);
  const unpack = value => JSON.parse(Buffer.from(value,"base64url").toString("utf8"));
  assert.deepEqual(unpack(head),{alg:"HS256",typ:"JWT"});
  const key = await webcrypto.subtle.importKey("raw",Buffer.from(env.LIVEKIT_API_SECRET),
    {name:"HMAC",hash:"SHA-256"},false,["verify"]);
  assert.equal(await webcrypto.subtle.verify("HMAC",key,Buffer.from(sig,"base64url"),Buffer.from(head+"."+body)),true);
  const bodyClaims = unpack(body), now = Math.floor(Date.now()/1000);
  assert.ok(bodyClaims.iss === env.LIVEKIT_API_KEY);
  assert.ok(bodyClaims.nbf <= now && bodyClaims.exp > now);
  assert.equal(bodyClaims.exp-bodyClaims.iat,lifespan);
  assert.ok(!JSON.stringify(bodyClaims).includes(env.LIVEKIT_API_SECRET));
  return bodyClaims;
}

async function checkCall(call,env,create) {
  const {url,options} = call;
  const method = create ? "CreateRoom":"ListRooms";
  assert.equal(url,env.LIVEKIT_URL.replace("wss://","https://").replace(/\/$/,"")+"/twirp/livekit.RoomService/"+method);
  assert.equal(options.method,"POST");
  assert.equal(options.redirect,"error");
  assert.ok(options.signal instanceof AbortSignal);
  assert.equal(options.headers["Content-Type"],"application/json");
  const auth = options.headers.Authorization;
  assert.ok(auth.startsWith("Bearer "));
  const service = await claims(auth.slice(7),env,30);
  assert.deepEqual(service.video,create?{roomCreate:true}:{roomList:true});
  assert.ok(!Object.hasOwn(service,"sub"));
  assert.ok(!Object.hasOwn(service,"agent"));
}

test("all configuration and the exact Cloud hostname are required before any request", async t => {
  const env=fixture(), calls=provider(t,()=>{throw Error("unexpected")});
  assert.equal(mod.groupEnabled(env),true);
  assert.equal(mod.groupEnabled({...env,LIVEKIT_URL:env.LIVEKIT_URL+"/"}),true);
  for(const url of ["", "ws://test.livekit.cloud", "wss://test.invalid", "wss://livekit.cloud",
      "wss://a.b.livekit.cloud", env.LIVEKIT_URL+".invalid", env.LIVEKIT_URL+"@invalid.test",
      env.LIVEKIT_URL+":8443",env.LIVEKIT_URL+"?x",env.LIVEKIT_URL+"/room",env.LIVEKIT_URL+"#x"]) {
    assert.equal(mod.groupEnabled({...env,LIVEKIT_URL:url}),false);
  }
  for(const config of [{}, {...env,LIVEKIT_ENABLED:true}, {...env,LIVEKIT_ENABLED:"false"},
      {...env,LIVEKIT_API_KEY:""}, {...env,LIVEKIT_API_SECRET:""}, {...env,LIVEKIT_API_SECRET:" ".repeat(36)},
      {...env,LIVEKIT_API_SECRET:env.LIVEKIT_API_KEY}, {...env,LIVEKIT_URL:"wss://invalid.test"}]) {
    assert.equal(mod.groupEnabled(config),false);
    assert.equal((await mod.conference(config,person())).status,503);
  }
  assert.equal(calls.length,0);
});

test("rejects invalid room, missing principal digest or non-UUID peer before lookup", async t => {
  const calls=provider(t,()=>{throw Error("unexpected")});
  for (const patch of [{room:"admin"},{room:"../lounge"},{actor:""},{actor:null},{peer:null},{peer:"other"}]) {
    assert.equal((await mod.conference(fixture(),{...person(),...patch})).status,400);
  }
  assert.equal(calls.length,0);
});

test("first join creates a 77-seat SFU room and verifies the read-back before returning a scoped JWT", async t => {
  const env=fixture(), input=person(), current=room();
  const calls=provider(t,(_,index)=>[listed(null),Response.json(current),listed(current)][index-1]);
  const response=await mod.conference(env,input);
  assert.equal(response.status,200);
  const bundle=await response.json();
  assert.deepEqual(Object.keys(bundle).sort(),["capacity","token","url"]);
  assert.equal(bundle.url,env.LIVEKIT_URL);
  assert.equal(bundle.capacity,77);
  assert.equal(calls.length,3);
  for(const [i,c] of calls.entries()) {
    await checkCall(c,env,i===1);
    if(i!==1) assert.deepEqual(c.body,{names:[current.name]});
    else assert.deepEqual(c.body,{name:current.name,maxParticipants:77,emptyTimeout:300,departureTimeout:120});
    assert.ok(!c.options.headers.Authorization.includes(bundle.token));
  }
  const token=await claims(bundle.token,env,90);
  assert.deepEqual(token.video,{room:current.name,roomJoin:true,canPublish:true,canSubscribe:true,
    canPublishSources:["microphone"],canPublishData:false,canUpdateOwnMetadata:false});
  assert.deepEqual(token.roomConfig,{maxParticipants:77,emptyTimeout:300,departureTimeout:120});
  assert.equal(token.name,input.name);
  assert.match(token.sub,/^[A-Za-z0-9_-]{43}$/);
  for(const v of [input.actor,input.peer]) assert.ok(!JSON.stringify(token).includes(v));
  assert.ok(!Object.hasOwn(token,"agent") && !Object.hasOwn(token,"sip"));
});

test("repeat joins recheck the current limit and cannot silently change it", async t => {
  const env=fixture(), input=person(), current=room();
  const calls=provider(t,()=>listed(current));
  assert.equal((await mod.conference(env,input)).status,200);
  current.maxParticipants=0;
  assert.equal((await mod.conference(env,input)).status,503);
  assert.equal(calls.length,2);
  for(const item of calls) await checkCall(item,env,false);
});

test("same session uses a stable pseudonym, independent across actors, peers and rooms", async t => {
  const input=person(), env=fixture();
  provider(t,({body}) => listed(room({name:body.names[0]})));
  const identities=[];
  for (const v of [input, input, {...input,peer:randomUUID()}, {...input,actor:person().actor},
      {...input,room:"theater"}, {...input,room:"reading",name:"\n\u202E"}]) {
    const data=await (await mod.conference(env,v)).json();
    const token=await claims(data.token,env,90);
    assert.equal(token.video.room,"kove-"+v.room);
    if(v.room==="reading") assert.equal(token.name,"Guest");
    identities.push(token.sub);
  }
  assert.equal(identities[0],identities[1]);
  assert.equal(new Set(identities).size,5);
});

test("occupancy 76 permits a token, 77 refuses a new one, and malformed counts fail closed", async t => {
  const env=fixture(), current=room({numParticipants:76});
  provider(t,()=>listed(current));
  assert.equal((await mod.conference(env,person())).status,200);
  for(const n of [77,78,-1,0.5,"77"]) {
    current.numParticipants=n;
    assert.equal((await mod.conference(env,person())).status,[77,78].includes(n)?409:503);
  }
});

test("a simultaneous creation conflict still requires authoritative room and limit confirmation", async t => {
  const current={sid:randomUUID(),name:"kove-lounge",max_participants:77,num_participants:23};
  const calls=provider(t,(_,index)=>[Response.json({}),new Response(null,{status:409}),listed(current)][index-1]);
  assert.equal((await mod.conference(fixture(),person())).status,200);
  assert.equal(calls.length,3);
  assert.deepEqual(calls[2].body,{names:[current.name]});
});

test("unknown, stale or unsafe room results cannot authorize a connection", async t => {
  const env=fixture();
  let queue;
  const calls=provider(t,()=>queue.shift());
  for (const values of [[listed(room({maxParticipants:78}))],[listed(room({maxParticipants:undefined}))],
      [listed(room({name:"unrelated"}))],[listed(room({max_participants:76}))],[listed(room({sid:""}))],
      [listed(room({activeRecording:true}))],[Response.json({rooms:[room(),room()]})],
      [listed(null),Response.json(room()),listed(null)],
      [listed(null),Response.json(room()),listed(room())],
      [listed(null),Response.json(room({maxParticipants:1}))]]) {
    queue=values;
    const response=await mod.conference(env,person());
    assert.equal(response.status,503);
    assert.deepEqual(Object.keys(await response.json()),["error"]);
  }
  assert.ok(calls.length>=10);
});

test("upstream failures never leak error bodies, credentials or management tokens", async t => {
  const env=fixture();
  let action;
  const calls=provider(t,()=>action());
  for(const f of [()=>{throw Error(env.LIVEKIT_API_SECRET)},()=>new Response(env.LIVEKIT_API_SECRET,{status:403}),
    ()=>new Response("invalid-json"),()=>new Response(null,{status:302})]) {
    action=f;
    const response=await mod.conference(env,person());
    const error=await response.text();
    assert.equal(response.status,503);
    assert.ok(!error.includes(env.LIVEKIT_API_SECRET));
    assert.ok(!error.includes(env.LIVEKIT_API_KEY));
    assert.ok(!error.includes(calls.at(-1).options.headers.Authorization.slice(7)));
  }
});
