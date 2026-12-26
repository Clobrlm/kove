"use strict";
const $=id=>document.getElementById(id), el=(tag,text,cls)=>{const x=document.createElement(tag);if(text!=null)x.textContent=text;if(cls)x.className=cls;return x};
const paths={book:"M12 6Q8 2 2 5V20Q8 17 12 21Q16 17 22 20V5Q16 2 12 6V21",edit:"M15 5l4 4M3 21l5-1L21 7l-4-4L4 16Z",cup:"M3 8h14v7c0 6-14 6-14 0ZM17 9h2c4 0 4 6-2 6M7 3v2m5-2v2",film:"M3 3h18v18H3zM7 3v18M17 3v18M7 12h10M3 8h4m10 0h4M3 16h4m10 0h4",mic:"M9 6a3 3 0 0 1 6 0v6a3 3 0 1 1-6 0ZM5 11v1a7 7 0 1 0 14 0v-1m-7 8v3m-3 0h6",lock:"M5 10h14v11H5z M8 10V7a4 4 0 1 1 8 0v3M12 14v3",play:"M6 4l13 8-13 8Z",plus:"M12 5v14M5 12h14",trash:"M4 6h16M9 6V3h6v3m-9 0 1 15h10l1-15m-8 5v6m4-6v6",send:"M3 4l18 8-18 8 3-8Zm3 8h15",chat:"M4 4h16v13H9l-5 4Z M8 9h8m-8 4h5",list:"M3 5h18M3 12h8M3 19h8M15 10l7 5-7 5Z",close:"M6 6l12 12M18 6 6 18"};
function icon(node,id){
 const ns="http://www.w3.org/2000/svg",svg=document.createElementNS(ns,"svg"),p=document.createElementNS(ns,"path");
 svg.setAttribute("aria-hidden","true");svg.setAttribute("viewBox","0 0 24 24");p.setAttribute("d",paths[id]);svg.append(p);node.replaceChildren(svg);return node;
}
document.querySelectorAll("[data-icon]").forEach(n=>icon(n,n.dataset.icon));
let channel="lounge",room="lounge",nickname="Guest",toast,timer,revision=0,busy=0,lastMsg="",lastQueue="",speaking=false,movieKey="",sourceURL="",syncing=false,lastClock=0,voiceReady=false,theaterCap="";
try{nickname=localStorage.getItem("kove-nick")?.trim().slice(0,24)||nickname}catch{}
function identity(){$("username").textContent=nickname;$("initial").textContent=Array.from(nickname)[0].toUpperCase()}
identity();
function notify(t){$("notice").textContent=t;$("notice").hidden=false;clearTimeout(toast);toast=setTimeout(()=>$("notice").hidden=true,4200)}
async function call(action,params={}){
 const r=await fetch("/api/room",{method:"POST",headers:{"Content-Type":"application/json","X-Kove":"1"},body:JSON.stringify({room:action==="chat"||action==="clear"?channel:room,chatRoom:channel,name:nickname,action,...params}),signal:AbortSignal.timeout(11000)});
 if(!r.headers.get("content-type")?.includes("application/json"))throw Error("Sign in again to reconnect.");
 const d=await r.json();if(!r.ok)throw Error(d.error||"Couldn’t connect.");return d;
}
function empty(where,id,label,note){
 const t=el("div",null,"empty");t.append(icon(el("i"),id),el("strong",label),el("span",note));where.replaceChildren(t);
}
function removeButton(row,what){
 const btn=el("button");btn.append(icon(el("i"),"close"));btn.title="Remove "+what;btn.setAttribute("aria-label",btn.title);
 btn.onclick=()=>mutate("remove",{id:row.id,room:what==="message"?channel:room});return btn;
}
function renderMessages(rows){
 const signature=JSON.stringify(rows);if(lastMsg===signature)return;lastMsg=signature;
 const log=$("log"),stick=log.scrollHeight-log.clientHeight-log.scrollTop<70;
 log.replaceChildren();$("clear").disabled=!rows.some(r=>r.mine);
 if(!rows.length)return empty(log,"chat","Start a conversation","Your messages stay in this room.");
 for(const r of rows){const article=el("article");if(r.mine)article.append(removeButton(r,"message"));
 article.append(el("strong",r.nick),el("time",new Date(r.stamp).toLocaleTimeString([],{hour:"numeric",minute:"2-digit"})),el("p",r.body));log.append(article)}
 if(stick||rows.at(-1).mine)log.scrollTop=log.scrollHeight;
}
function renderQueue(rows){
 const signature=JSON.stringify(rows);if(lastQueue===signature)return;lastQueue=signature;
 const t=$("titles");t.replaceChildren();$("total").textContent=rows.length||"";
 if(!rows.length)return empty(t,"list","No titles yet",room==="reading"?"Add a book or magazine to discuss.":"Add a film or show to watch later.");
 rows.forEach((r,i)=>{const row=el("div",null,"item"),info=el("div");info.append(el("strong",r.body),el("div","Added by "+r.nick,"sub"));row.append(el("span",String(i+1).padStart(2,"0"),"order"),info);if(r.mine)row.append(removeButton(r,"title"));t.append(row)});
}
let voiceMode="off",voiceRoom="",joining=false,liveVoice;
const sharedVoice={call,notify,audioRoot:$("audioRoot"),change({active,muted,count,names=[],speakers=[]}){
 speaking=active;
 for(const b of [$("join"),$("mobileVoice")])b.querySelector("span").textContent=active?"Leave voice":"Join voice";
 for(const b of [$("mute"),$("mobileMute")]){b.hidden=!active;b.textContent=muted?"Unmute mic":"Mute mic"}
 if(active){
   $("voiceInfo").textContent=$("mobileStatus").textContent=voiceRoom+" · "+count+" in voice";
   $("people").textContent=(speakers.length?"Speaking · "+speakers.join(", ")+"\n":"")+names.join(" · ");
 } else { $("people").textContent="";showVoice() }
}};
const smallRoom=createVoice(sharedVoice), groupRoom=createGroupVoice(sharedVoice);
let sdkPromise;
function loadRoomSDK(){
 if(globalThis.LivekitClient)return Promise.resolve();
 if(!sdkPromise)sdkPromise=new Promise((resolve,reject)=>{
  const node=el("script");node.src="/livekit.js";node.onload=resolve;node.onerror=()=>{sdkPromise=null;reject(Error("SDK unavailable"))};document.head.append(node);
 });
 return sdkPromise;
}
function showVoice(){
 if(!speaking)$("voiceInfo").textContent=$("mobileStatus").textContent=voiceReady?(voiceMode==="group"?"Up to 77 people":"Small room · up to 4"):"Voice offline";
}
for(const b of [$("join"),$("mobileVoice")])b.onclick=async()=>{
 if(speaking)return liveVoice.leave();
 if(joining)return;
 if(!voiceReady)return notify("Group voice is offline. Your microphone is off.");
 joining=true;
 const selected=room;
 try{
   const group=voiceMode==="group";
   if(group)await loadRoomSDK();
   if(selected!==room||!voiceReady)return;
   liveVoice=group?groupRoom:smallRoom;voiceRoom=$("roomTitle").textContent;
   await liveVoice.join(room,nickname);
 }catch{notify("Could not start group voice.")}finally{joining=false}
};
for(const b of [$("mute"),$("mobileMute")])b.onclick=()=>liveVoice?.toggleMute();
async function refresh(){
 clearTimeout(timer);const token=++revision;
 try{
   const d=await call("state");if(token!==revision)return;
   $("connection").className="up";$("connection").textContent="Connected";
   if(d.theaterCapability)theaterCap=d.theaterCapability;renderQueue(d.queue);renderMessages(d.messages);voiceReady=d.voice;voiceMode=d.voiceMode;showVoice();
   if(!speaking)$("people").textContent=d.peers.map(p=>p.nick).join(" · ");
   if(d.clock)await follow(d.clock,d.now);
 }catch(e){
   if(token!==revision)return;
   $("connection").className="";$("connection").textContent="Reconnecting…";voiceReady=false;showVoice();
   if(!lastMsg)empty($("log"),"chat","Room unavailable",e.message);
 }finally{
   if(token===revision)timer=setTimeout(refresh,document.hidden?30000:$("sync").checked?1700:5500);
 }
}
async function mutate(action,params){
 try{await call(action,params);await refresh();return true}catch(e){notify(e.message);return false}
}
function textChannel(which,load=true){
 if(!["lounge","theater","reading"].includes(which))return;
 channel=which;
 $("chatTitle").value=which;
 for(const button of document.querySelectorAll("[data-channel]")) {
   if(button.dataset.channel===which)button.setAttribute("aria-current","true");else button.removeAttribute("aria-current");
 }
 $("message").placeholder="Message #"+({lounge:"general",theater:"watch-chat",reading:"book-club"})[which];
 $("message").value="";lastMsg="";$("log").replaceChildren();
 if(load){
   document.body.classList.remove("hide-chat");$("chatToggle").setAttribute("aria-pressed","true");refresh();
 }
}
$("chatTitle").onchange=()=>textChannel($("chatTitle").value);
for(const b of document.querySelectorAll("[data-channel]"))b.onclick=()=>textChannel(b.dataset.channel);
function switchTo(value){
 if(!["lounge","theater","reading"].includes(value)||room===value)return;
 if(!speaking)liveVoice?.leave();eject();closeDocument();room=value;revision++;lastQueue=lastMsg="";$("log").replaceChildren();$("titles").replaceChildren();$("total").textContent="";
 for(const id of ["lounge","theater","reading"]){if(room===id)$(id).setAttribute("aria-current","page");else $(id).removeAttribute("aria-current")}
 const isTheater=room==="theater",reading=room==="reading";
 const title=reading?"Reading room":isTheater?"Movie theater":"Lounge";
 document.title="Kove · "+title;$("roomTitle").textContent=title;textChannel(value,false);
 $("collection").textContent=reading?"Reading list":"Lineup";
 $("intro").textContent=reading?"Read a PDF, magazine or text file here while you talk. Only you see the pages.":isTheater?"Choose a video you’re allowed to play. It stays on this device.":"Hang out in voice, watch a movie or read together.";
 icon($("watch").querySelector("i"),reading?"book":"play");$("watch").querySelector("span").textContent=reading?"Open a book or magazine":isTheater?"Choose local video":"Open theater";
 $("message").value="";if(!speaking)$("people").textContent="";
 refresh();
}
$("reading").onclick=()=>switchTo("reading");
$("chatToggle").onclick=()=>{const hidden=document.body.classList.toggle("hide-chat");$("chatToggle").setAttribute("aria-pressed",String(!hidden))};
$("lounge").onclick=()=>switchTo("lounge");$("theater").onclick=()=>switchTo("theater");
$("watch").onclick=()=>room==="reading"?$("docInput").click():room==="theater"?$("picker").click():switchTo("theater");
function sheet(title,hint,label,initial,maximum,doIt){
 $("headline").textContent=title;$("hint").textContent=hint;$("entry").value=initial;$("entry").maxLength=maximum||1;
 $("entry").setAttribute("aria-label",title);$("entry").required=!!maximum;$("entry").hidden=!maximum;$("save").textContent=label;
 $("sheet").showModal();if(maximum)$("entry").select();
 $("edit").onsubmit=async e=>{e.preventDefault();const val=$("entry").value.trim();if(maximum&&!val)return;
   $("save").disabled=true;try{if(await doIt(val))$("sheet").close()}finally{$("save").disabled=false}};
}
$("cancel").onclick=()=>$("sheet").close();
$("new").onclick=()=>sheet(room==="reading"?"Add to reading list":"Add to lineup","Only the title is shared with the room.","Add title","",100,body=>mutate("add",room==="theater"&&theaterCap?{body,capability:theaterCap}:{body}));
$("who").onclick=()=>sheet("Display name","Use up to 24 characters. Previous messages keep the name you used.","Save",nickname,24,val=>{
 nickname=val;identity();try{localStorage.setItem("kove-nick",val)}catch{}return true});
$("clear").onclick=()=>sheet("Clear my messages?","Your messages will be removed from this room on every device.","Clear","",0,()=>mutate("clear",{}));
$("post").onsubmit=async e=>{
 e.preventDefault();const field=$("message"),body=field.value.trim(),here=channel;if(!body||busy)return;
 busy=1;try{if(await mutate("chat",{body})&&here===channel&&field.value.trim()===body)field.value=""}finally{busy=0;field.focus()}
};
const player=$("screen");
let queue=[],slot=0;
function eject(){
 queue=[];slot=0;movieKey="";$("sync").checked=false;lastClock=0;player.pause();player.removeAttribute("src");player.load();
 if(sourceURL)URL.revokeObjectURL(sourceURL);sourceURL="";$("tools").hidden=player.hidden=true;$("picker").value="";
}
$("eject").onclick=eject;$("replace").onclick=()=>$("picker").click();
function selectFilm(index,auto=false){
 if(!queue.length)return;
 slot=(index+queue.length)%queue.length;
 const f=queue[slot];
 $("sync").checked=false;lastClock=0;movieKey="";player.pause();
 if(sourceURL)URL.revokeObjectURL(sourceURL);
 sourceURL=URL.createObjectURL(f);player.src=sourceURL;$("tools").hidden=player.hidden=false;
 $("sync").disabled=true;
 $("prevMovie").disabled=$("nextMovie").disabled=queue.length<2;
 player.onloadedmetadata=async()=>{
   const src=sourceURL,duration=Math.round(player.duration*10);
   const digest=await crypto.subtle.digest("SHA-256",new TextEncoder().encode("kove-v1/"+f.size+"/"+duration));
   if(src!==sourceURL)return;
   movieKey=Array.from(new Uint8Array(digest),n=>n.toString(16).padStart(2,"0")).join("");$("sync").disabled=false;
 };
 if(auto)player.play().catch(()=>notify("Press Play to continue."));
}
$("picker").onchange=()=>{
 const files=Array.from($("picker").files).filter(f=>f.type.startsWith("video/"));
 if(!files.length||room!=="theater")return notify("Choose a supported video.");
 eject();queue=files;selectFilm(0);
};
$("prevMovie").onclick=()=>selectFilm(slot-1,true);
$("nextMovie").onclick=()=>selectFilm(slot+1,true);
player.onended=()=>{if(slot+1<queue.length)selectFilm(slot+1,true)};
$("playMovie").onclick=()=>player.paused?player.play().catch(()=>notify("Check the video file.")):player.pause();
player.onplay=()=>$("playMovie").textContent="Pause";player.onpause=()=>$("playMovie").textContent="Play";
player.onerror=()=>{if(sourceURL){notify("This browser can’t play that file. Try an MP4.");eject()}};
let lockUntil=0,seq=0;
async function tell(){
 if(!movieKey||!$("sync").checked||syncing||Date.now()<lockUntil||player.readyState<1)return;
 const n=++seq;
 try{await call("clock",{key:movieKey,position:player.currentTime,playing:!player.paused,capability:theaterCap||undefined});if(n===seq)refresh()}
 catch(e){$("sync").checked=false;notify(e.message)}
}
async function follow(c,now){
 if(!$("sync").checked||!movieKey||c.key!==movieKey||c.id<=lastClock||syncing||player.readyState<1)return;
 lastClock=c.id;syncing=true;
 try{
   const target=Math.min(player.duration,c.position+(c.playing?Math.max(0,now-c.stamp)/1000:0));
   if(Math.abs(player.currentTime-target)>0.8)player.currentTime=target;
   if(c.playing&&player.paused&&target<player.duration)await player.play();
   if(!c.playing&&!player.paused)player.pause();
 }catch{notify("Press play on this device to join the screening.")}
 finally{lockUntil=Date.now()+450;syncing=false}
}
$("sync").onchange=async()=>{
 if(!$("sync").checked)return;
 notify("Sync shares a size and duration fingerprint, play state and position. Select the same file on each device.");
 lastClock=0;await refresh();if(!lastClock)tell();
};
for(const event of ["play","pause","seeked"])player.addEventListener(event,tell);
window.addEventListener("pagehide",()=>{liveVoice?.leave();eject();closeDocument();clearTimeout(timer);revision++});
window.addEventListener("pageshow",e=>{if(e.persisted)refresh()});
document.addEventListener("visibilitychange",()=>{if(!document.hidden)refresh()});refresh();

let fileHref="",readRevision=0;
function closeDocument(){
 readRevision++;
 $("pages").replaceChildren();$("reader").hidden=true;$("scene").hidden=false;
 if(fileHref)URL.revokeObjectURL(fileHref);
 fileHref="";$("docInput").value="";$("fileTitle").textContent="";
}
$("changeDoc").onclick=()=>$("docInput").click();$("endDoc").onclick=closeDocument;
$("pop").onclick=()=>{if(fileHref)window.open(fileHref,"_blank","noopener,noreferrer")};
$("docInput").onchange=async()=>{
 const f=$("docInput").files[0];if(!f||room!=="reading")return;
 const pdf=/\.pdf$/i.test(f.name),text=/\.(txt|md)$/i.test(f.name);
 if(!pdf&&!text)return notify("Choose a PDF, Markdown or plain text file.");
 if(text&&f.size>8*1024*1024)return notify("Text preview supports up to 8 MB.");
 closeDocument();const rev=readRevision;
 try{
  const type=pdf?"application/pdf":"text/plain;charset=UTF-8";
  if(pdf&&!(await f.slice(0,8).text()).startsWith("%PDF-"))throw Error("Unsupported PDF");
  const body=pdf?null:await f.text();
  if(rev!==readRevision||room!=="reading")return;
  fileHref=URL.createObjectURL(new Blob([f],{type}));
  const view=el(pdf?"iframe":"pre");
  if(pdf){view.title="Private document reader";view.src=fileHref}
  else{view.textContent=body;view.tabIndex=0}
  $("fileTitle").textContent=f.name;$("pages").replaceChildren(view);$("reader").hidden=false;$("scene").hidden=true;
  $("reader").scrollIntoView({block:"nearest"});
 }catch{if(rev===readRevision)notify("That file could not be read. Choose a different document.")}
};
