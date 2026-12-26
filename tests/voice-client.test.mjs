import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// All relay names and IPs below are test or documentation placeholders.
const source = readFileSync(new URL('../client/voice.js', import.meta.url), 'utf8');
const host='candidate:a 1 udp 1 192.0.2.1 49455 typ host';
const relay='candidate:b 1 udp 2 198.51.100.4 49101 typ relay raddr 192.0.2.1 rport 49455';
const sdp='v=0\r\nc=IN IP4 192.0.2.1\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=candidate:a 1 udp 1 192.0.2.1 49455 typ host\r\n';
function lab({active=true, servers, peer='b', presence, mic, refused=false}={}) {
  let requests=0, stopped=0, removed=0;
  const actions=[], updates=[], notices=[], links=[], media=[], tasks=new Map();
  const track={kind:'audio',enabled:true,stop(){stopped++}};
  const stream={getTracks:()=>[track],getAudioTracks:()=>[track]};
  class FakePC{
    constructor(props){this.props=props;this.ice=[];links.push(this)}
    addTrack(t){assert.equal(t,track)}
    createOffer(){return {type:'offer',sdp}}
    createAnswer(){return {type:'answer',sdp}}
    setLocalDescription(desc){this.local=desc}
    setRemoteDescription(desc){this.remoteDescription=desc}
    addIceCandidate(data){this.ice.push(data)}
    close(){this.closed=true}
  }
  const shell={
    crypto:{randomUUID:()=>peer},isSecureContext:true,TextEncoder,RTCPeerConnection:FakePC,
    navigator:{userActivation:{isActive:active},mediaDevices:{getUserMedia(){requests++;return mic||Promise.resolve(stream)}}},
    document:{createElement:()=>({play:async()=>{},remove:()=>removed++})},
    setTimeout(fn,ms){tasks.set(fn,ms);return fn},clearTimeout(fn){tasks.delete(fn)}
  };
  vm.runInNewContext(source,shell);
  const api=shell.createVoice({change:m=>updates.push(m),notify:m=>notices.push(m),
    audioRoot:{appendChild(el){media.push(el)}},async call(action,data){
      actions.push({action,data});
      if(action==='turn'){
        if(refused)throw new Error("disabled");
        return {iceServers:servers||[{urls:['stun:invalid','turns:relay.test:443?transport=tcp'],username:'user',credential:'ephemeral'}]};
      }
      if(action==='voice')return presence||{peers:[],signals:[]};
      return {ok:true};
    }
  });
  return {api,actions,updates,notices,links,track,stream,media,tasks,counts:()=>[requests,stopped,removed]};
}

test('no microphone without a click plus usable TURN credentials',async()=>{
  for (const opts of [{active:false},{refused:true},{servers:[]},{servers:[{urls:'stun:only'}]},{servers:[{urls:'turns:relay.test:443',username:'user'}]}]){
    const x=lab(opts);await x.api.join('lounge','Guest');assert.deepEqual(x.counts(),[0,0,0]);assert.equal(x.links.length,0);
  }
});

test('offer strips private paths, relay ICE only, audio, mute and exit',async()=>{
  const x=lab({presence:{peers:[{peer:'c'}],signals:[]}});await x.api.join('lounge','Guest');
  const link=x.links[0];assert.equal(link.props.iceTransportPolicy,'relay');
  assert.equal(link.props.iceServers[0].urls.length,1);
  assert.match(link.props.iceServers[0].urls[0],/^turns:/);
  const sent=()=>x.actions.filter(a=>a.action==='signal').map(a=>a.data.data);
  assert.equal(sent()[0].description.type,'offer');
  assert.ok(!sent()[0].description.sdp.includes('candidate:'));
  assert.ok(!sent()[0].description.sdp.includes('192.0.2.1'));
  link.onicecandidate({candidate:{candidate:host+' typ relay'}});
  link.onicecandidate({candidate:{candidate:host}});assert.equal(sent().length,1);
  link.onicecandidate({candidate:{candidate:relay}});assert.equal(sent().length,2);
  assert.ok(!/rport|raddr/.test(sent()[1].candidate.candidate));
  link.ontrack({track:x.track,streams:[x.stream]});assert.equal(x.media[0].srcObject,x.stream);
  x.api.toggleMute();assert.equal(x.track.enabled,false);assert.equal(x.updates.at(-1).muted,true);
  x.api.toggleMute();assert.equal(x.track.enabled,true);
  await x.api.leave();assert.deepEqual(x.counts(),[1,1,1]);assert.equal(x.tasks.size,0);
  assert.equal(link.closed,true);assert.equal(x.media[0].srcObject,null);assert.equal(x.actions.at(-1).action,'leave');
});

test('a queued relay candidate waits until an offer, ignoring inbound host ICE',async()=>{
  const signals=[{from:'a',data:{candidate:{candidate:host}}},{from:'a',data:{candidate:{candidate:relay}}},
    {from:'a',data:{description:{type:'offer',sdp:'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n'}}}];
  const x=lab({presence:{peers:[{peer:'a'}],signals}});await x.api.join('theater','Guest');
  assert.equal(x.links[0].ice.length,1);
  assert.equal(x.actions.at(-1).data.data.description.type,'answer');await x.api.leave();
});

test('four remote peers exceed capacity, leaving without active mic',async()=>{
  const x=lab({presence:{peers:['a','c','d','e'].map(peer=>({peer})),signals:[]}});await x.api.join('theater','Guest');
  assert.deepEqual(x.counts(),[1,1,0]);assert.equal(x.links.length,0);assert.equal(x.tasks.size,0);
});

test('canceling a pending microphone request also stops a late result',async()=>{
  const p=Promise.withResolvers();const x=lab({mic:p.promise});const joining=x.api.join('lounge','Guest');
  await new Promise(setImmediate);assert.equal(x.counts()[0],1);await x.api.leave();p.resolve(x.stream);
  await joining;assert.deepEqual(x.counts(),[1,1,0]);assert.equal(x.actions.length,1);
});

test('a relay failure releases every track and stops polling',async()=>{
  const x=lab({presence:{peers:[{peer:'c'},{peer:'a'},{peer:'d'}],signals:[]}});await x.api.join('theater','Guest');
  assert.equal(x.updates.at(-1).count,4);x.links[0].connectionState='failed';x.links[0].onconnectionstatechange();
  assert.ok(x.links.every(link=>link.closed));assert.deepEqual(x.counts(),[1,1,0]);assert.equal(x.tasks.size,0);
});

