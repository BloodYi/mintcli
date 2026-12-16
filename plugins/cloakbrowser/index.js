// CF 穿透 · CloakBrowser — plugin tab: general CF-bypass fetch, license key, CLI usage, HLTV relay (one consumer).
const css=`
.cbp{font:14px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif;max-width:760px;margin:0 auto;padding:24px 20px;color:var(--cbp-fg)}
.cbp h2{font-size:18px;margin:0 0 4px}.cbp .sub{color:var(--cbp-mute);margin:0 0 20px;font-size:13px}
.cbp .card{border:1px solid var(--cbp-line);border-radius:12px;padding:16px 18px;margin-bottom:14px;background:var(--cbp-card)}
.cbp .card h3{font-size:14px;margin:0 0 10px}
.cbp .row{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
.cbp input[type=password],.cbp input[type=number],.cbp input[type=text]{flex:1;min-width:200px;padding:8px 10px;border-radius:8px;border:1px solid var(--cbp-line);background:var(--cbp-bg);color:var(--cbp-fg);font:inherit}
.cbp input[type=number]{flex:0 0 80px;min-width:0}
.cbp button{padding:8px 14px;border-radius:8px;border:1px solid var(--cbp-line);background:var(--cbp-bg);color:var(--cbp-fg);cursor:pointer;font:inherit}
.cbp button.primary{background:#10b981;border-color:#10b981;color:#fff}.cbp button:disabled{opacity:.5;cursor:default}
.cbp .opt{display:flex;justify-content:space-between;align-items:center;padding:8px 0;border-top:1px solid var(--cbp-line)}.cbp .opt:first-of-type{border-top:0}
.cbp .opt small{display:block;color:var(--cbp-mute);font-size:12px}
.cbp .pill{display:inline-block;padding:1px 8px;border-radius:99px;font-size:12px;background:var(--cbp-chip)}
.cbp .ok{color:#10b981}.cbp .bad{color:#ef4444}.cbp .warn{color:#f59e0b}.cbp .mute{color:var(--cbp-mute)}
.cbp .msg{margin-top:8px;font-size:13px;min-height:1.2em}
.cbp code{font-size:12px;background:var(--cbp-chip);padding:1px 6px;border-radius:6px}
.cbp .tog{position:relative;width:40px;height:22px;flex:none}.cbp .tog input{opacity:0;width:0;height:0}
.cbp .tog span{position:absolute;inset:0;border-radius:99px;background:var(--cbp-chip);transition:.15s;cursor:pointer}
.cbp .tog span:before{content:"";position:absolute;width:18px;height:18px;left:2px;top:2px;border-radius:50%;background:#fff;transition:.15s;box-shadow:0 1px 2px #0003}
.cbp .shot{margin-top:12px;max-width:100%;border:1px solid var(--cbp-line);border-radius:8px;display:block}
.cbp pre{white-space:pre-wrap;word-break:break-all;max-height:320px;overflow:auto;font-size:12px;background:var(--cbp-bg);border:1px solid var(--cbp-line);border-radius:8px;padding:10px;margin:8px 0 0}
.cbp details{margin-top:10px}.cbp summary{cursor:pointer;color:var(--cbp-mute)}
.cbp h3 .pill{margin-left:6px;font-weight:400}
.cbp .tog input:checked+span{background:#10b981}.cbp .tog input:checked+span:before{transform:translateX(18px)}`;
const THEMES={dark:{'--cbp-fg':'#e5e7eb','--cbp-mute':'#9ca3af','--cbp-line':'#2f3542','--cbp-card':'#171b22','--cbp-bg':'#0f1217','--cbp-chip':'#2a303b'},
  light:{'--cbp-fg':'#1f2328','--cbp-mute':'#6b7280','--cbp-line':'#e7e2da','--cbp-card':'#ffffff','--cbp-bg':'#faf9f7','--cbp-chip':'#eee9e1'}};
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function ago(ms){if(!ms)return '从未';const m=Math.round((Date.now()-ms)/60000);return m<1?'刚刚':m<60?m+' 分钟前':Math.round(m/60)+' 小时前';}
const RELAY={ok:['正常','ok'],idle:['空闲（没有待处理赛事）','ok'],disabled:['已暂停（插件开关关闭）','warn'],error:['出错','bad']};
let timer=null,unsub=null;
export async function mount(el,api){
  const root=document.createElement('div');root.className='cbp';const style=document.createElement('style');style.textContent=css;
  el.replaceChildren(style,root);
  const theme=()=>{for(const [k,v]of Object.entries(THEMES[api.context.theme==='light'?'light':'dark']))root.style.setProperty(k,v);};
  theme();unsub=api.onContextChange(theme);
  let st=null,busy=false,msg='',msgCls='',fUrl='',fWait='',fBusy=false,fRes=null;
  const call=async(m,p,b)=>{try{return await api.rpc(m,p,b);}catch(e){return {ok:false,error:'插件服务未响应：'+e.message};}};
  function render(){
    if(!st){root.innerHTML='<p class="mute">加载中…</p>';return;}
    const r=st.relay||{},[rl,rc]=RELAY[r.status]||['未知','mute'];
    root.innerHTML=`
<h2>CF 穿透 · CloakBrowser</h2>
<p class="sub">隐身 Chromium（CloakBrowser），可以打开开了 Cloudflare 人机验证的网站，拿到真实页面。总开关在「设置 → 插件」，关掉后所有用途都停止。在这里输入网址就能试，其他程序和 Claude 可以用 <code>cf-fetch</code> 命令调用。HLTV 战报只是用到它的地方之一。免费版同一时间只能开一个浏览器，多个请求会自动排队。</p>
<div class="card"><h3>通用穿透</h3>
 <div class="row"><input type="text" id="cbp-url" placeholder="https://…" value="${esc(fUrl)}"><button class="primary" id="cbp-go" ${fBusy||!st.settings.generalFetch?'disabled':''}>${fBusy?'打开中…':'打开'}</button></div>
 <div class="row" style="margin-top:8px"><input type="text" id="cbp-wait" placeholder="可选：等页面出现这段文字再返回" value="${esc(fWait)}"></div>
 ${st.settings.generalFetch?'':'<div class="msg warn">「通用穿透」已关闭，请在下方用途里打开</div>'}
 ${fRes?(fRes.error&&!fRes.title?`<div class="msg bad">${esc(fRes.error)}</div>`:`
 <div class="opt" style="margin-top:10px"><div>结果</div><div class="${fRes.passed?'ok':'bad'}">${fRes.passed?'已穿透':'未通过：'+esc(fRes.error||'')} · HTTP ${esc(fRes.status??'—')} · ${esc(fRes.seconds)} 秒</div></div>
 <div class="opt"><div>标题</div><div class="mute" style="max-width:70%;text-align:right">${esc(fRes.title)}</div></div>
 <div class="opt"><div>最终地址</div><div class="mute" style="max-width:70%;text-align:right;word-break:break-all">${esc(fRes.finalUrl)}</div></div>
 <div class="row" style="margin-top:8px"><button id="cbp-copy">复制 HTML</button><button id="cbp-dl">下载 HTML</button><span class="mute" style="font-size:12px">${Math.round((fRes.htmlBytes||0)/1024)} KB${(fRes.htmlBytes||0)>200000?'（界面里只保留前 200 KB，完整内容请用 cf-fetch --html）':''}</span></div>
 ${fRes.screenshot?`<img class="shot" src="${fRes.screenshot}" alt="screenshot">`:''}
 <details><summary>页面文字</summary><pre>${esc(fRes.text||'')}</pre></details>`):''}
</div>
<div class="card"><h3>许可证密钥</h3>
 <div class="mute" style="margin-bottom:8px">${st.hasKey?`已保存 <code>${esc(st.keyHint)}</code>${st.plan?` · <span class="pill">${esc(st.plan)}</span>`:''}`:(st.fileFallback?'插件内未保存，暂用本机 <code>/root/.cloakbrowser/license.key</code>':'<span class="bad">未设置</span>')}</div>
 <div class="row"><input type="password" id="cbp-key" placeholder="${st.hasKey?'输入新密钥可替换；留空保持不变':'cb_…'}" autocomplete="new-password"><button class="primary" id="cbp-save" ${busy?'disabled':''}>保存并验证</button></div>
 <div class="msg ${msgCls}">${esc(msg)}</div></div>
<div class="card"><h3>命令行 / 给其他程序用</h3>
 <pre>cf-fetch https://example.com                 # 输出 JSON：ok、status、title、finalUrl
cf-fetch URL --html page.html --screenshot s.png --text
cf-fetch URL --wait-for "关键文字" --timeout 90</pre>
 <div class="mute" style="font-size:12px;margin-top:6px">密钥和开关读取本插件的配置；插件关闭时返回 exit 3。穿透成功 exit 0，没通过验证 exit 2。</div></div>
<div class="card"><h3>用途</h3>
 <div class="opt"><div>通用穿透（本页 + cf-fetch 命令）<small>关 = 只给下面的 QQ 机器人用</small></div><label class="tog"><input type="checkbox" id="cbp-gen" ${st.settings.generalFetch?'checked':''}><span></span></label></div>
</div>
<div class="card"><h3>接入：QQ 机器人 · HLTV 战报<span class="pill">每 10 分钟</span></h3>
 <div class="mute" style="font-size:12px;margin-bottom:6px">广州服务器的 IP 过不了 HLTV，所以由本机代为抓取：赛事结束后取官方 Rating 3.0 前十和 MVP 照片。</div>
 <div class="opt"><div>HLTV 官方赛事数据<small>关 = 不访问 HLTV，MVP 战报直接用 Dust2 估算</small></div><label class="tog"><input type="checkbox" id="cbp-hltv" ${st.settings.hltvStats?'checked':''}><span></span></label></div>
 <div class="opt"><div>MVP 海报配真人照片<small>关 = 用金色星章图案代替，少一次页面访问</small></div><label class="tog"><input type="checkbox" id="cbp-photo" ${st.settings.mvpPhoto?'checked':''}><span></span></label></div>
 <div class="opt"><div>每轮最多处理几个赛事<small>每个赛事访问 HLTV 3 个页面</small></div><input type="number" id="cbp-max" min="1" max="5" value="${esc(st.settings.maxEventsPerRun)}"></div>
 <div class="opt"><div>上次运行</div><div><span class="${rc}">${rl}</span> · <span class="mute">${ago(r.at)}</span></div></div>
 ${r.detail?`<div class="opt"><div>详情</div><div class="mute" style="max-width:60%;text-align:right">${esc(r.detail)}</div></div>`:''}
 <div class="opt"><div>定时器 <code>qq-hltv-relay.timer</code></div><div class="${st.timer==='active'?'ok':'bad'}">${st.timer==='active'?'运行中（每 10 分钟）':esc(st.timer||'未知')}</div></div>
 <div class="row" style="margin-top:10px"><button id="cbp-run" ${st.running?'disabled':''}>${st.running?'正在运行…':'立即运行一次'}</button><button id="cbp-refresh">刷新</button></div></div>`;
    root.querySelector('#cbp-save').onclick=async()=>{const k=root.querySelector('#cbp-key').value.trim();if(!k){msg='请输入密钥';msgCls='warn';render();return;}
      busy=true;msg='正在向许可证服务器验证…';msgCls='mute';render();const r=await call('POST','/config',{licenseKey:k});busy=false;
      if(r.ok){st=r;msg='已保存'+(r.plan?`（${r.plan}）`:'');msgCls='ok';}else{msg=r.error||'保存失败';msgCls='bad';}render();};
    const opt=async()=>{const r=await call('POST','/config',{generalFetch:root.querySelector('#cbp-gen').checked,hltvStats:root.querySelector('#cbp-hltv').checked,mvpPhoto:root.querySelector('#cbp-photo').checked,maxEventsPerRun:Number(root.querySelector('#cbp-max').value)});if(r.ok)st=r;render();};
    root.querySelector('#cbp-gen').onchange=opt;root.querySelector('#cbp-hltv').onchange=opt;root.querySelector('#cbp-photo').onchange=opt;root.querySelector('#cbp-max').onchange=opt;
    root.querySelector('#cbp-run').onclick=async()=>{await call('POST','/run');st.running=true;render();setTimeout(load,4000);};
    root.querySelector('#cbp-refresh').onclick=load;
    const u=root.querySelector('#cbp-url'),w=root.querySelector('#cbp-wait');u.oninput=()=>{fUrl=u.value;};w.oninput=()=>{fWait=w.value;};
    const go=async()=>{fUrl=u.value.trim();fWait=w.value;if(!fUrl)return;if(!/^https?:\/\//.test(fUrl))fUrl='https://'+fUrl;fBusy=true;fRes=null;render();
      const r=await call('POST','/fetch',{url:fUrl,waitFor:fWait.trim()});fBusy=false;fRes=r.ok?r:{error:r.error||'失败'};render();};
    root.querySelector('#cbp-go').onclick=go;u.onkeydown=e=>{if(e.key==='Enter'&&!fBusy)go();};
    const cp=root.querySelector('#cbp-copy');if(cp)cp.onclick=async()=>{try{await navigator.clipboard.writeText(fRes.html||'');cp.textContent='已复制';}catch{cp.textContent='复制失败';}};
    const dl=root.querySelector('#cbp-dl');if(dl)dl.onclick=()=>{const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([fRes.html||''],{type:'text/html'}));a.download=(new URL(fRes.finalUrl||fUrl).hostname||'page')+'.html';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),5000);};
  }
  async function load(){const r=await call('GET','/status');const typing=root.contains(document.activeElement)&&document.activeElement.tagName==='INPUT';if(r.ok){st={...r,plan:r.plan??st?.plan};}else if(!st){root.innerHTML=`<p class="bad">${esc(r.error)}</p>`;return;}if(!typing||!root.querySelector('.card'))render();}
  render();await load();timer=setInterval(load,30000);
}
export function unmount(el){clearInterval(timer);timer=null;unsub?.();unsub=null;el.replaceChildren();}
