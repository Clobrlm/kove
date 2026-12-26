import { readFileSync as read, writeFileSync as write, mkdirSync as mkdir, copyFileSync as copy } from "node:fs";
const get = (path) => read(path, "utf8");
const pages = {"/":get("client/index.html"),"/group-voice.js":get("client/group-voice.js"),"/livekit.js":get("vendor/livekit-client.umd.js"),"/room.js":get("client/room.js"),"/voice.js":get("client/voice.js"),"/kove.css":get("client/kove.css"),"/cove.svg":get("client/cove.svg")};
const code = "const files = " + JSON.stringify(pages) + ";\n" + get("server/conference.js") + "\n" + get("server/worker.js");
for (const p of ["dist/server","dist/.openai","worker"]) mkdir(p,{recursive:true});
write("worker/index.js",code);
write("dist/server/index.js",code);
if (process.argv.includes("--local")) {
  write("dist/.openai/hosting.json",JSON.stringify({d1:"DB",r2:null}));
} else copy(".openai/hosting.json","dist/.openai/hosting.json");
