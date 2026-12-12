const json = (data, status=200) => new Response(JSON.stringify(data), {status,headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store"}});
const roomCode = () => Math.random().toString(36).slice(2,6).toUpperCase();

export default {
 async fetch(request, env) {
  const url = new URL(request.url);
  if (url.pathname === "/api/rooms" && request.method === "POST") {
   const code = roomCode();
   const stub = env.ROOMS.get(env.ROOMS.idFromName(code));
   const res = await stub.fetch("https://room.internal/init?code="+code);
   return json(await res.json(),201);
  }
  if (url.pathname.startsWith("/api/rooms/")) {
   const code = url.pathname.split("/")[3]?.toUpperCase();
   if (!code) return json({error:"رمز الغرفة غير صحيح"},400);
   const id = env.ROOMS.idFromName(code);
   const path = url.pathname.replace(new RegExp("^/api/rooms/"+code,"i"),"");
   return env.ROOMS.get(id).fetch(new Request("https://room.internal"+path+(url.search||""),request));
  }
  return env.ASSETS.fetch(request);
 }
};

export class Room {
 constructor(state) { this.state=state; this.sockets=new Map(); }
 async fetch(request) {
  const url=new URL(request.url);
  if(url.pathname==="/init") {
   let room=await this.state.storage.get("room");
   if(!room){room={code:url.searchParams.get("code")||roomCode(),status:"lobby",players:[],hostId:null,round:0,submissions:[],votes:{},createdAt:Date.now()};await this.state.storage.put("room",room);}
   return json({code:room.code});
  }
  if(url.pathname==="/ws") {
   if(request.headers.get("Upgrade")!=="websocket") return new Response("WebSocket required",{status:426});
   const room=await this.state.storage.get("room");
   const player=room?.players.find(p=>p.id===url.searchParams.get("playerId")&&p.token===url.searchParams.get("token"));
   if(!player)return new Response("Unauthorized",{status:401});
   player.online=true;await this.state.storage.put("room",room);
   const pair=new WebSocketPair(),client=pair[0],server=pair[1];server.accept();
   this.sockets.set(server,player.id);
   server.addEventListener("message",e=>this.onMessage(server,e.data));
   server.addEventListener("close",()=>this.disconnect(server));
   server.addEventListener("error",()=>this.disconnect(server));
   server.send(JSON.stringify({type:"state",state:await this.publicState(player.id)}));
   await this.broadcast();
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
 async disconnect(socket) {
  const playerId=this.sockets.get(socket);this.sockets.delete(socket);
  if(!playerId)return;
  const room=await this.state.storage.get("room");
  const player=room?.players.find(p=>p.id===playerId);
  if(player){player.online=false;await this.state.storage.put("room",room);await this.broadcast();}
 }
 async onMessage(socket,raw) {
  try {
   const msg=JSON.parse(raw),result=await this.action(msg);
   if(result.error)socket.send(JSON.stringify({type:"error",message:result.error}));
   else await this.broadcast();
  } catch { try{socket.send(JSON.stringify({type:"error",message:"تعذر معالجة الطلب"}));}catch{} }
 }
 async publicState(viewerId) {
  const r=await this.state.storage.get("room");if(!r)return null;
  return {
   code:r.code,status:r.status,players:r.players.map(p=>({id:p.id,name:p.name,online:p.online!==false})),
   round:r.round,selectedId:r.selectedId,hostId:r.hostId,
   submissions:r.submissions.map(s=>({id:s.id,kind:s.kind,text:s.text,audio:s.audio||null})),
   mySubmitted:r.submissions.some(s=>s.from===viewerId),
   hasVoted:Boolean(r.votes[viewerId]),
   votes:Object.keys(r.votes).length,roundCount:r.players.length
  };
 }
 async broadcast() {
  for(const [socket,playerId] of [...this.sockets]) {
   try{socket.send(JSON.stringify({type:"state",state:await this.publicState(playerId)}));}
   catch{this.sockets.delete(socket);}
  }
 }
 async action(m) {
  const r=await this.state.storage.get("room");if(!r)return {error:"الغرفة غير موجودة"};
  if(m.action==="join") {
   const name=String(m.name||"").trim().slice(0,24);if(!name)return {error:"اكتب اسمك"};
   if(r.status!=="lobby")return {error:"بدأت اللعبة بالفعل"};
   if(r.players.length>=4)return {error:"الغرفة مكتملة"};
   if(r.players.some(p=>p.name.toLowerCase()===name.toLowerCase()))return {error:"الاسم مستخدم في الغرفة"};
   const used=new Set(r.players.map(p=>p.secret)),nums=[1,2,3,4,5,6,7,8,9].filter(n=>!used.has(n));
   const secret=nums[Math.floor(Math.random()*nums.length)];
   const p={id:crypto.randomUUID(),name,secret,token:crypto.randomUUID(),online:true};
   r.players.push(p);if(!r.hostId)r.hostId=p.id;
   await this.state.storage.put("room",r);
   return {ok:true,player:{id:p.id,token:p.token,number:p.secret}};
  }
  const p=r.players.find(x=>x.id===m.playerId&&x.token===m.token);
  if(!p)return {error:"تعذر التحقق من اللاعب"};
  if(m.action==="start") {
   if(p.id!==r.hostId)return {error:"فقط منشئ الغرفة يستطيع بدء اللعبة"};
   if(r.players.length<3)return {error:"تحتاج الغرفة إلى 3 لاعبين على الأقل"};
   if(r.status!=="lobby")return {error:"اللعبة بدأت"};
   r.status="playing";r.round=0;r.selectedId=r.players[0].id;r.submissions=[];r.votes={};
  } else if(m.action==="submit") {
   if(r.status!=="playing")return {error:"لا توجد جولة نشطة"};
   if(p.id===r.selectedId)return {error:"اللاعب المختار لا يرسل سؤالًا"};
   if(r.submissions.some(s=>s.from===p.id))return {error:"أرسلت مشاركتك بالفعل"};
   const kind=m.kind==="audio"?"audio":"text";let text=String(m.text||"").trim().slice(0,500),audio=null;
   if(kind==="text"&&!text)return {error:"اكتب السؤال أولًا"};
   if(kind==="audio"){audio=String(m.audio||"");if(!audio.startsWith("data:audio/")||audio.length>2800000)return {error:"التسجيل غير صالح أو حجمه كبير"};}
   r.submissions.push({id:crypto.randomUUID(),from:p.id,kind,text,audio});
  } else if(m.action==="vote") {
   if(r.status!=="playing")return {error:"التصويت غير متاح"};
   if(p.id===r.selectedId)return {error:"اللاعب المختار لا يصوّت"};
   if(r.submissions.length!==r.players.length-1)return {error:"انتظر اكتمال المشاركات قبل التصويت"};
   if(r.votes[p.id])return {error:"سبق وأرسلت تصويتك"};
   if(!r.players.some(x=>x.id===m.guessId)||m.guessId===p.id)return {error:"اختيار غير صالح"};
   r.votes[p.id]=m.guessId;
   if(Object.keys(r.votes).length===r.players.length-1)r.status="results";
  } else if(m.action==="next") {
   if(p.id!==r.hostId)return {error:"فقط منشئ الغرفة يستطيع الانتقال للجولة التالية"};
   if(r.status!=="results")return {error:"لم تنته الجولة"};
   r.round++;if(r.round>=r.players.length){r.status="finished";}else{r.status="playing";r.selectedId=r.players[r.round].id;r.submissions=[];r.votes={};}
  } else if(m.action==="reveal") {
   if(p.id!==r.hostId)return {error:"فقط منشئ الغرفة يستطيع كشف النتائج"};
   if(r.status!=="finished")return {error:"لم تنته اللعبة"};
   return {ok:true,reveal:{players:r.players.map(x=>({id:x.id,name:x.name,number:x.secret})),rounds:r.players.map((x,i)=>({round:i+1,selected:x.name}))}};
  } else return {error:"أمر غير معروف"};
  await this.state.storage.put("room",r);return {ok:true};
 }
}
