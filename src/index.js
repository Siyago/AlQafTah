const json = (data, status=200) => new Response(JSON.stringify(data), {status,headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store"}});
const roomCode = () => Math.random().toString(36).slice(2,6).toUpperCase();
export default {
 async fetch(request, env) {
  const url = new URL(request.url);
  if (url.pathname.startsWith("/api/rooms/")) {
   const code = url.pathname.split("/")[3]?.toUpperCase();
   if (!code) return json({error:"رمز الغرفة غير صحيح"},400);
   const id = env.ROOMS.idFromName(code);
   return env.ROOMS.get(id).fetch(new Request("https://room.internal"+url.pathname.replace("/api/rooms/"+code,"")+(url.search||""),request));
  }
  if (url.pathname === "/api/rooms" && request.method === "POST") {
   const code = roomCode();
   const stub = env.ROOMS.get(env.ROOMS.idFromName(code));
   const res = await stub.fetch("https://room.internal/init?code="+code);
   const data = await res.json();
   return json(data,201);
  }
  return env.ASSETS.fetch(request);
 }
};
export class Room {
 constructor(state) { this.state=state; this.sockets=new Set(); }
 async fetch(request) {
  const url=new URL(request.url);
  if(url.pathname==="/init") {
   let room=await this.state.storage.get("room");
   if(!room){room={code:url.searchParams.get("code")||roomCode(),status:"lobby",players:[],round:0,submissions:[],votes:{},createdAt:Date.now()};await this.state.storage.put("room",room);}
   return json({code:room.code});
  }
  if(url.pathname==="/ws") {
   if(request.headers.get("Upgrade")!=="websocket") return new Response("WebSocket required",{status:426});
   const room=await this.state.storage.get("room");const player=room?.players.find(p=>p.id===url.searchParams.get("playerId")&&p.token===url.searchParams.get("token"));
   if(!player)return new Response("Unauthorized",{status:401});
   const pair=new WebSocketPair();const client=pair[0],server=pair[1];server.accept();
   this.sockets.add(server);server.addEventListener("message",e=>this.onMessage(server,e.data));server.addEventListener("close",()=>this.sockets.delete(server));server.addEventListener("error",()=>this.sockets.delete(server));
   server.send(JSON.stringify({type:"state",state:await this.publicState()}));
   return new Response(null,{status:101,webSocket:client});
  }
  if(url.pathname==="/action" && request.method==="POST") {
   let body;try{body=await request.json()}catch{return json({error:"طلب غير صالح"},400);}
   const result=await this.action(body);
   if(result.error)return json({error:result.error},400);
   await this.broadcast();return json(result);
  }
  return json({error:"Not found"},404);
 }
 async onMessage(socket,raw){try{const msg=JSON.parse(raw);const result=await this.action(msg);if(result.error)socket.send(JSON.stringify({type:"error",message:result.error}));else await this.broadcast();}catch{}}
 async publicState(){
  const r=await this.state.storage.get("room");if(!r)return null;
  return {code:r.code,status:r.status,players:r.players.map(p=>({id:p.id,name:p.name,online:p.online!==false})),round:r.round,selectedId:r.selectedId,submissions:r.submissions.map(s=>({id:s.id,from:s.from,kind:s.kind,text:s.text,audio:s.audio||null})),votes:Object.keys(r.votes).length,roundCount:r.players.length};
 }
 async broadcast(){const state=JSON.stringify({type:"state",state:await this.publicState()});for(const s of [...this.sockets]){try{s.send(state)}catch{this.sockets.delete(s)}}}
 async action(m){
  const r=await this.state.storage.get("room");if(!r)return {error:"الغرفة غير موجودة"};
  if(m.action==="join"){
   const name=String(m.name||"").trim().slice(0,24);if(!name)return {error:"اكتب اسمك"};
   if(r.status!=="lobby")return {error:"بدأت اللعبة بالفعل"};
   if(r.players.length>=4)return {error:"الغرفة مكتملة"};
   if(r.players.some(p=>p.name.toLowerCase()===name.toLowerCase()))return {error:"الاسم مستخدم في الغرفة"};
   const used=new Set(r.players.map(p=>p.secret));const nums=[1,2,3,4,5,6,7,8,9].filter(n=>!used.has(n));
   const secret=nums[Math.floor(Math.random()*nums.length)];
   const p={id:crypto.randomUUID(),name,secret,token:crypto.randomUUID(),online:true};r.players.push(p);await this.state.storage.put("room",r);return {ok:true,player:{id:p.id,token:p.token,number:p.secret}};
  }
  const p=r.players.find(x=>x.id===m.playerId&&x.token===m.token);if(!p)return {error:"تعذر التحقق من اللاعب"};
  if(m.action==="start"){
   if(r.players.length<3)return {error:"تحتاج الغرفة إلى 3 لاعبين على الأقل"};
   if(r.status!=="lobby")return {error:"اللعبة بدأت"};
   r.status="playing";r.round=0;r.selectedId=r.players[0].id;r.submissions=[];r.votes={};
  } else if(m.action==="submit"){
   if(r.status!=="playing")return {error:"لا توجد جولة نشطة"};
   if(p.id===r.selectedId)return {error:"اللاعب المختار لا يرسل سؤالًا"};
   if(r.submissions.some(s=>s.from===p.id))return {error:"أرسلت مشاركتك بالفعل"};
   const kind=m.kind==="audio"?"audio":"text";let text=String(m.text||"").trim().slice(0,500);let audio=null;
   if(kind==="text"&&!text)return {error:"اكتب السؤال أولًا"};
   if(kind==="audio"){audio=String(m.audio||"");if(!audio.startsWith("data:audio/")||audio.length>2800000)return {error:"التسجيل غير صالح أو حجمه كبير"};}
   r.submissions.push({id:crypto.randomUUID(),from:p.id,kind,text,audio});
  } else if(m.action==="vote"){
   if(r.status!=="playing")return {error:"التصويت غير متاح"};
   if(p.id===r.selectedId)return {error:"اللاعب المختار لا يصوّت"};
   if(!r.players.some(x=>x.id===m.guessId)||m.guessId===p.id)return {error:"اختيار غير صالح"};
   r.votes[p.id]=m.guessId;
   if(Object.keys(r.votes).length===r.players.length-1)r.status="results";
  } else if(m.action==="next"){
   if(r.status!=="results")return {error:"لم تنته الجولة"};
   r.round++;if(r.round>=r.players.length){r.status="finished";}else{r.status="playing";r.selectedId=r.players[r.round].id;r.submissions=[];r.votes={};}
  } else if(m.action==="reveal"){
   if(r.status!=="finished")return {error:"لم تنته اللعبة"};
   const result={players:r.players.map(x=>({id:x.id,name:x.name,number:x.secret})),rounds:r.players.map((x,i)=>({round:i+1,selected:x.name}))};
   return {ok:true,reveal:result};
  } else return {error:"أمر غير معروف"};
  await this.state.storage.put("room",r);return {ok:true};
 }
}