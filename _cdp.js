
// _cdp.js — headless Chrome check: console errors + screenshots (desktop + mobile)
const CDP = require('node:child_process').spawn(
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  ['--headless=new','--disable-gpu','--use-angle=swiftshader',
   '--remote-debugging-pipe','--no-sandbox','--window-size=1280,800','about:blank'],
  {stdio:['pipe','pipe','pipe','pipe']}
);
// remote-debugging-pipe needs fd 3/4 — use the port instead:
CDP.kill();
const {spawn} = require('node:child_process');
const PORT = 9333;
const chrome = spawn('C:/Program Files/Google/Chrome/Application/chrome.exe', [
  '--headless=new','--disable-gpu','--use-angle=swiftshader',
  `--remote-debugging-port=${PORT}`,'--no-sandbox','--no-first-run',
  '--window-size=1280,800','about:blank'
], {stdio:'ignore'});

const sleep = ms => new Promise(r=>setTimeout(r,ms));
async function getWs(){
  for(let i=0;i<50;i++){
    try{
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
      const page = list.find(p=>p.type==='page');
      if(page) return page.webSocketDebuggerUrl;
    }catch(e){}
    await sleep(300);
  }
  throw new Error('chrome not reachable');
}

(async()=>{
  const wsUrl = await getWs();
  const ws = new WebSocket(wsUrl);
  let id=0; const pend=new Map();
  const send=(method,params={})=>new Promise(res=>{ const i=++id; pend.set(i,res); ws.send(JSON.stringify({id:i,method,params})); });
  ws.onmessage=ev=>{
    const m=JSON.parse(ev.data);
    if(m.id && pend.has(m.id)){ pend.get(m.id)(m); pend.delete(m.id); }
  };
  const logs=[];
  ws.addEventListener('message',ev=>{
    const m=JSON.parse(ev.data);
    if(m.method==='Runtime.consoleAPICalled') logs.push('[console.'+m.params.type+'] '+m.params.args.map(a=>a.value??a.description??'').join(' '));
    if(m.method==='Log.entryAdded') logs.push('[log] '+m.params.entry.level+': '+m.params.entry.text);
    if(m.method==='Runtime.exceptionThrown') logs.push('[EXCEPTION] '+JSON.stringify(m.params.exceptionDetails.exception?.description||m.params.exceptionDetails.text));
  });
  await new Promise(r=>ws.addEventListener('open',r));
  await send('Runtime.enable'); await send('Log.enable'); await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride',{width:1280,height:800,deviceScaleFactor:1,mobile:false});

  const mode = process.argv[2]||'desktop';
  let url = 'file:///C:/Users/Andrew/Desktop/wt/Projects/blackwhole/index.html';
  if(mode==='mobile'){
    await send('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:2,mobile:true});
    await send('Emulation.setUserAgentOverride',{userAgent:'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'});
    url += '#mobiletest';
  }
  const t0=Date.now();
  await send('Page.navigate',{url});
  await sleep(6000); // let it render frames

  // probe state from the page
  const probe = await send('Runtime.evaluate',{expression:`(function(){
    const e=document.getElementById('err');
    return JSON.stringify({
      errVisible: e && getComputedStyle(e).display!=='none',
      errText: e ? e.textContent.slice(0,300) : null,
      fps: (document.getElementById('fpsv')||{}).textContent,
      res: (document.getElementById('res')||{}).textContent,
      canvasW: cv ? cv.width : (window.cv? 'n/a':'?'),
      hasGL: !!document.querySelector('canvas#gl')
    });
  }).call(window)`,returnByValue:true});
  console.log('PROBE', probe.result?.result?.value ?? JSON.stringify(probe.result?.exceptionDetails||probe).slice(0,400));
  console.log('LOGS:'); logs.forEach(l=>console.log('  '+l));

  const shot = await send('Page.captureScreenshot',{format:'png'});
  require('fs').writeFileSync('_shot_'+mode+'.png', Buffer.from(shot.result.data,'base64'));
  console.log('screenshot saved _shot_'+mode+'.png, elapsed', Date.now()-t0,'ms');
  ws.close(); chrome.kill(); process.exit(0);
})().catch(e=>{ console.error('FAIL',e); chrome.kill(); process.exit(1); });
