// CloakBrowser plugin server: stores the license key + options, reports relay status,
// can trigger one relay run. Listens on 127.0.0.1 only; the host proxies /rpc/* to it.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import {execFile} from 'node:child_process';
import os from 'node:os';

const DATA=path.join(process.env.HOME||'/var/lib/cloudcli','.claude-code-ui','plugin-data','cloakbrowser');
const CONFIG=path.join(DATA,'config.json'),STATUS=path.join(DATA,'relay-status.json');
const PY='/home/ubuntu/cloakbrowser/venv/bin/python';
const DEFAULTS={licenseKey:'',generalFetch:true,hltvStats:true,mvpPhoto:true,maxEventsPerRun:2};
fs.mkdirSync(DATA,{recursive:true,mode:0o700});

const read=(f,d=null)=>{try{return JSON.parse(fs.readFileSync(f,'utf8'));}catch{return d;}};
const config=()=>({...DEFAULTS,...(read(CONFIG,{})||{})});
function save(c){const t=CONFIG+'.'+process.pid+'.tmp';fs.writeFileSync(t,JSON.stringify(c,null,1),{mode:0o600});fs.renameSync(t,CONFIG);}
const hint=k=>k?k.slice(0,3)+'…'+k.slice(-4):'';
function run(cmd,args,{input,timeout=30000,maxBuffer=256*1024}={}){
  return new Promise(resolve=>{
    const p=execFile(cmd,args,{timeout,maxBuffer,env:{PATH:'/usr/bin:/bin',HOME:'/root'}},(err,stdout,stderr)=>resolve({err,stdout:String(stdout),stderr:String(stderr)}));
    if(input!=null){p.stdin.end(input);}
  });
}
async function validate(key){
  const r=await run(PY,['-c','import json,sys\nfrom cloakbrowser.license import validate_license\ni=validate_license(sys.stdin.read().strip())\nprint(json.dumps({"valid":bool(i and i.valid),"plan":getattr(i,"plan",None),"expires":getattr(i,"expires",None)}))'],{input:key,timeout:30000});
  try{return JSON.parse(r.stdout.trim().split('\n').at(-1));}catch{return {valid:null,error:'无法连接许可证服务器'};}
}
async function status(){
  const c=config(),s=read(STATUS),timer=await run('systemctl',['is-active','qq-hltv-relay.timer']),svc=await run('systemctl',['is-active','qq-hltv-relay.service']);
  const next=await run('systemctl',['show','qq-hltv-relay.timer','-p','NextElapseUSecRealtime','--value']);
  return {ok:true,hasKey:Boolean(c.licenseKey),keyHint:hint(c.licenseKey),plan:c.licensePlan||null,fileFallback:fs.existsSync('/root/.cloakbrowser/license.key'),
    settings:{generalFetch:c.generalFetch!==false,hltvStats:c.hltvStats!==false,mvpPhoto:c.mvpPhoto!==false,maxEventsPerRun:c.maxEventsPerRun},
    relay:s,timer:timer.stdout.trim(),running:svc.stdout.trim()==='activating',nextRun:next.stdout.trim()};
}
async function body(req){let b='';for await(const ch of req){b+=ch;if(b.length>65536)throw Error('too large');}return b?JSON.parse(b):{};}
const server=http.createServer(async(req,res)=>{
  const send=o=>{res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify(o));};
  try{
    const url=new URL(req.url,'http://x');
    if(req.method==='GET'&&url.pathname==='/status')return send(await status());
    if(req.method==='POST'&&url.pathname==='/config'){
      const b=await body(req),c=config();
      if(typeof b.licenseKey==='string'&&b.licenseKey.trim()){
        const k=b.licenseKey.trim();
        if(!/^cb_[A-Za-z0-9_-]{8,200}$/.test(k))return send({ok:false,error:'密钥格式不对，应以 cb_ 开头'});
        const v=await validate(k);
        if(v.valid===false)return send({ok:false,error:'许可证服务器判定该密钥无效或已过期'});
        c.licenseKey=k;c.licensePlan=v.plan||null;c.licenseCheckedAt=Date.now();
      }
      if(b.clearKey===true){c.licenseKey='';delete c.licensePlan;}
      for(const k of ['generalFetch','hltvStats','mvpPhoto'])if(typeof b[k]==='boolean')c[k]=b[k];
      if(Number.isFinite(b.maxEventsPerRun))c.maxEventsPerRun=Math.max(1,Math.min(5,Math.round(b.maxEventsPerRun)));
      save(c);return send({...(await status()),saved:true,plan:c.licensePlan||null});
    }
    if(req.method==='POST'&&url.pathname==='/fetch'){
      // General CF-bypass fetch via /usr/local/bin/cf-fetch (same switch/key, shared one-browser lock).
      const b=await body(req),u=String(b.url||'').trim(),w=String(b.waitFor||'').slice(0,200);
      if(!/^https?:\/\/\S+$/.test(u)||u.length>2000)return send({ok:false,error:'网址需以 http:// 或 https:// 开头'});
      const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cbp-')),shot=path.join(dir,'s.png'),html=path.join(dir,'p.html');
      try{
        const r=await run('/usr/local/bin/cf-fetch',[u,'--screenshot',shot,'--html',html,'--text','--timeout','60',...(w?['--wait-for',w]:[])],{timeout:420000,maxBuffer:4*1024*1024});
        let out;try{out=JSON.parse(r.stdout.trim().split('\n').at(-1));}catch{return send({ok:false,error:(r.stderr.trim().split('\n').at(-1)||'抓取失败').slice(0,300)});}
        if(fs.existsSync(shot))out.screenshot='data:image/png;base64,'+fs.readFileSync(shot).toString('base64');
        if(fs.existsSync(html))out.html=fs.readFileSync(html,'utf8').slice(0,200000);
        out.passed=out.ok;out.ok=true;return send(out);
      }finally{fs.rmSync(dir,{recursive:true,force:true});}
    }
    if(req.method==='POST'&&url.pathname==='/run'){
      const r=await run('systemctl',['start','--no-block','qq-hltv-relay.service']);
      return send({ok:!r.err,error:r.err?'无法启动中继服务':undefined});
    }
    res.writeHead(404,{'content-type':'application/json'});res.end('{"ok":false}');
  }catch(e){send({ok:false,error:String(e.message||e).slice(0,200)});}
});
server.listen(0,'127.0.0.1',()=>console.log(JSON.stringify({ready:true,port:server.address().port})));
