// This runs as a temporary executable, with no access to a real CLI or project.
export const FAKE_KIMI = `#!/usr/bin/env node
import { createServer } from "node:http";
import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { WebSocketServer } from ${JSON.stringify(import.meta.resolve("ws"))};
if (process.argv.slice(2).join(" ") !== "web --host 127.0.0.1 --port 0 --json") process.exit(2);
const file = name => new URL(name, import.meta.url);
const save = () => writeFileSync(file("sessions.json"), JSON.stringify(sessions));
const sessions = existsSync(file("sessions.json")) ? JSON.parse(readFileSync(file("sessions.json"))) : {};
save();
const proxy = process.env.HTTPS_PROXY ? "proxy" : "direct";
appendFileSync(file("starts"), proxy+" "+process.pid+"\\n");
const token = randomUUID();
const sockets = new Map();
const turns = new Map();
const background = new Set();
const cancelling = new Set();
const profiles = new Map();
const refresh = cwd => profiles.set(cwd, readdirSync(join(cwd, ".kimi-code", "agents")));
function emit(id, type, data) {
  sockets.get(id)?.send(JSON.stringify({type,session_id:id,turn_id:turns.get(id),...data}));
}
function say(id, text) {
  const item = {type:"assistant_message",item_id:randomUUID()};
  emit(id,"item.started",{item});
  emit(id,"item.delta",{item_id:item.item_id,field:"text",delta:text});
  emit(id,"item.ended",{item:{...item,text}});
}
function end(id, outcome="completed") {
  emit(id,"context",{context_tokens:262144,max_context_tokens:1048576});
  emit(id,"turn.ended",{turn:{turn_id:turns.get(id),kind:"agent",outcome}});
  turns.delete(id);
}
function prompt(id, text) {
  const session = sessions[id];
  session.prompts.push(text);
  save();
  turns.set(id,randomUUID());
  emit(id,"turn.started",{turn:{turn_id:turns.get(id),kind:"agent"}});
  if (text==="tool" || text==="question") {
    const question = text==="question";
    if (!question) {
      emit(id,"item.started",{item:{item_id:"reason",type:"reasoning"}});
      emit(id,"item.delta",{item_id:"reason",field:"text",delta:"private"});
      say(id,"Let me check");
      const item = {item_id:"t-1",type:"tool_call",name:"Bash"};
      emit(id,"item.started",{item});
      emit(id,"item.updated",{item:{...item,input:JSON.stringify({command:"pwd"})}});
    }
    const request = question ? {questions:[{id:"first"},{id:"q-97"}]} : {tool_name:"Bash",tool_input_display:{command:"pwd"}};
    const event = {status:"pending",kind:question?"question":"approval",interaction_id:"same",request};
    emit(id,"interaction",event);
    emit(id,"interaction",event);
    return;
  }
  if (text==="background") background.add(id);
  if (text==="read") {
    const item = {item_id:"r-1",type:"tool_call",name:"Read"};
    emit(id,"item.started",{item});
    emit(id,"item.ended",{item:{...item,input:{path:"/w/a.md"}}});
  } else if (text==="hold") return say(id,"working");
  else if (text==="crash") return process.exit(3);
  else if (text==="disconnect") return sockets.get(id).terminate();
  else if (text==="refuse") return end(id,"failed");
  else say(id,text==="state" ? JSON.stringify(session) : "echo:"+text);
  end(id);
}
const server=createServer(async(req,res)=>{
  const reply=(data,code=0,msg="")=>res.end(JSON.stringify({data,code,msg}));
  const path=req.url.slice("/api/v1/".length);
  if(path==="healthz") return reply({ok:true});
  if(req.headers.authorization!=="Bearer "+token) return reply(null,40101);
  let raw="";
  for await (const chunk of req) raw+=chunk;
  const body=raw?JSON.parse(raw):{};
  if(path==="models") return reply({items:[
    {model:"kimi-code/default",display_name:"K2.8 Preview",provider:"",support_efforts:["low","high","max"],default_effort:"max"},
    {model:"kimi-code/k3",display_name:"K3",provider:"Kimi K3",support_efforts:["low","high"],default_effort:"high"},
  ]});
  if (path==="sessions") {
    if (existsSync(file("unauthorized"))) return reply(null,40101,"authentication required");
    const id=randomUUID(), cwd=body.cwd, settings=body.agent_config;
    if(!profiles.has(cwd)) refresh(cwd);
    if(settings.profile && !profiles.get(cwd).includes(settings.profile+".md")) return reply(null,40001,"unknown profile");
    sessions[id]={session:id,settings,cwd,prompts:[],proxy};
    save();
    return reply({id,activity:"idle"});
  }
  const [,id,action]=path.match(/^sessions\\/([^/:]+)(.*)$/)??[];
  const session=sessions[id];
  if (!session) return reply(null,40401,"missing");
  if(action==="") {
    const activity=turns.has(id)?"turn":background.has(id)?"background":"idle";
    if(cancelling.delete(id)) background.delete(id);
    return reply({id,activity});
  }
  if(action===":delete") { delete sessions[id]; save(); return reply({deleted:true}); }
  if(action===":reload") {
    if(turns.has(id)) return reply(null,40901,"busy");
    refresh(session.cwd);
    return reply({});
  }
  if(action==="/profile") {
    if (background.has(id)) return reply(null,40901,"background work still active");
    session.settings={...session.settings,...body.agent_config};
    save();
    return reply({});
  }
  if(action==="/prompts"){
    const text=body.content[0].text;
    if(text==="unauthorized") return reply(null,40101,"authentication required");
    if(text==="declined") return reply({status:"rejected"});
    reply({status:"running"});
    return prompt(id,text);
  }
  if(action===":cancel"){
    if(body.include_background!==true) return reply(null,40001,"missing background flag");
    if(background.has(id)){
      cancelling.add(id);
      appendFileSync(file("cancelled"),id+"\\n");
    }
    if(turns.has(id))end(id,"interrupted");
    return reply({});
  }
  if(action==="/interactions/same"){
    if(session.prompts.at(-1)==="question"){
      const answers=body.answers;
      if(body.kind!=="question" || !answers || Array.isArray(answers) || Object.keys(answers).length!==2
        || answers.first?.kind!=="skipped" || answers["q-97"]?.kind!=="skipped") {
        return reply(null,40001,"expected skipped answers keyed by question id");
      }
    }
    emit(id,"interaction",{status:"ended",interaction_id:"same"});
    say(id,body.kind==="approval"?body.decision:JSON.stringify(body.answers));
    end(id);
    return reply({});
  }
  return reply(null,40001,"unsupported");
});
const wss=new WebSocketServer({server});
wss.on("connection",(ws,req)=>{
  if(req.headers.authorization!=="Bearer "+token) return ws.close();
  ws.on("message",buffer=>{
    const msg=JSON.parse(buffer);
    const id=msg.session_id;
    sockets.set(id,ws);
    ws.send(JSON.stringify({type:"response",request_id:msg.request_id,code:0}));
    emit(id,"turns",{turns:[{items:[{type:"assistant_message",text:"old"}]}]});
  });
});
server.listen(0,"127.0.0.1",()=>console.log(JSON.stringify({
  origin:"http://127.0.0.1:"+server.address().port,token,kimi_agent_protocol_version:"1.0.0"
})));
`;
