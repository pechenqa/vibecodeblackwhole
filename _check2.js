// _check2.js — full verification: desktop render + inertia + mobile bottom-sheet
const {spawn} = require('node:child_process');
const fs = require('fs');
const PORT = 9444;
const chrome = spawn('C:/Program Files/Google/Chrome/Application/chrome.exe', [
  '--headless=new','--disable-gpu','--use-angle=swiftshader',
  `--remote-debugging-port=${PORT}`,'--no-sandbox','--no-first-run',
  '--window-size=1280,800','about:blank'
], {stdio:'ignore'});
const sleep = ms => new Promise(r=>setTimeout(r,ms));
const errors = [];
async function getWs(){
  for(let i=0;i<60;i++){
    try{
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
      const page = list.find(p=>p.type==='page');
      if(page) return page.webSocketDebuggerUrl;
    }catch(e){}
    await sleep(300);
  }
  throw new Error('chrome not reachable');
}
async function main(){
  const ws = await getWs();
  const C = new (require('node:stream'))();  // placeholder
  const {WebSocket} = globalThis; // node 22+ has native WebSocket
  const sock = new WebSocket(ws);
  await new Promise(r=>sock.addEventListener('open',r));
  let id = 0; const pend = {};
  sock.addEventListener('message', ev=>{
    const m = JSON.parse(ev.data);
    if(m.id && pend[m.id]){ pend[m.id](m); delete pend[m.id]; }
  });
  const send = (method, params={}) => new Promise(res=>{
    const i = ++id; pend[i] = res;
    sock.send(JSON.stringify({id:i, method, params}));
  });
  const evaluate = async expr => {
    const r = await send('Runtime.evaluate', {expression:expr, returnByValue:true});
    return r.result && r.result.result ? r.result.result.value : undefined;
  };
  const shot = async name => {
    const r = await send('Page.captureScreenshot', {format:'png'});
    fs.writeFileSync(name, Buffer.from(r.result.data,'base64'));
  };
  const mouse = (type,x,y) => send('Input.dispatchMouseEvent',
    {type, x, y, button:'left', clickCount:1, buttons:type==='mouseMoved'?1:1});

  await send('Runtime.enable'); await send('Page.enable');
  sock.addEventListener('message', ev=>{
    const m = JSON.parse(ev.data);
    if(m.method==='Runtime.consoleAPICalled' && m.params.type==='error')
      errors.push(m.params.args.map(a=>a.value||a.description).join(' '));
    if(m.method==='Log.entryAdded' && m.params.entry.level==='error')
      errors.push(m.params.entry.text);
  });
  await send('Log.enable');

  // ── DESKTOP ────────────────────────────────────────────────
  await send('Page.navigate', {url:'file:///C:/Users/Andrew/Desktop/wt/Projects/blackwhole/index.html'});
  await sleep(4500);
  const webgl = await evaluate(`(()=>{ const c=document.getElementById('gl');
    const g=c.getContext('webgl2'); return 'canvas '+c.width+'x'+c.height; })()`);
  const fpsTxt = await evaluate(`document.getElementById('fpsv').textContent + ' | ' + document.getElementById('res').textContent`);
  console.log('DESKTOP webgl/canvas:', webgl, '| HUD:', fpsTxt);
  await shot('_v_desktop.png');

  // ── DRAG + INERTIA ────────────────────────────────────────
  // snapshot before drag
  await shot('_v_before_drag.png');
  await mouse('mousePressed', 640, 400);
  for(let i=1;i<=10;i++) await mouse('mouseMoved', 640+i*12, 400);
  await mouse('mouseReleased', 760, 400);
  await sleep(60);  await shot('_v_release.png');
  await sleep(700); await shot('_v_after_inertia.png');

  // ── MOBILE EMULATION ──────────────────────────────────────
  await send('Emulation.setDeviceMetricsOverride',
    {width:390, height:844, deviceScaleFactor:2, mobile:true});
  await send('Emulation.setTouchEmulationEnabled', {enabled:true});
  await send('Page.navigate', {url:'file:///C:/Users/Andrew/Desktop/wt/Projects/blackwhole/index.html?m=1'});
  await sleep(4000);
  const mob = await evaluate(`(()=>{
    const p=document.getElementById('panel'), g=document.getElementById('gear'),
          grab=document.getElementById('grab'), h=document.getElementById('hint');
    const ps=getComputedStyle(p), gs=getComputedStyle(g);
    return JSON.stringify({
      panelBottom: ps.bottom, panelPos: ps.position, panelRadius: ps.borderTopLeftRadius,
      panelOpen: p.classList.contains('open'),
      gearDisplay: gs.display, gearW: gs.width,
      grabDisplay: getComputedStyle(grab).display,
      hintText: h.textContent,
      canvas: document.getElementById('gl').width+'x'+document.getElementById('gl').height,
      res: document.getElementById('res').textContent,
      q: document.getElementById('q').value
    });
  })()`);
  console.log('MOBILE state:', mob);
  await shot('_v_mobile_closed.png');

  // tap gear → open sheet
  await send('Input.dispatchTouchEvent', {type:'touchStart', touchPoints:[{x:390-10-23,y:10+23}]});
  await send('Input.dispatchTouchEvent', {type:'touchEnd', touchPoints:[]});
  await sleep(600);
  const open1 = await evaluate(`(()=>{const p=document.getElementById('panel');
    const ps=getComputedStyle(p);
    return JSON.stringify({open:p.classList.contains('open'), transform:ps.transform});})()`);
  console.log('MOBILE after gear tap:', open1);
  await shot('_v_mobile_open.png');

  // tap grab → close sheet
  await send('Input.dispatchTouchEvent', {type:'touchStart', touchPoints:[{x:195,y:844-54+20}]});
  await send('Input.dispatchTouchEvent', {type:'touchEnd', touchPoints:[]});
  await sleep(600);
  const open2 = await evaluate(`document.getElementById('panel').classList.contains('open')`);
  console.log('MOBILE after grab tap (open=false expected):', open2);
  await shot('_v_mobile_after_grab.png');

  console.log('CONSOLE ERRORS:', errors.length ? errors.join(' || ') : '(none)');
  sock.close(); chrome.kill(); process.exit(0);
}
main().catch(e=>{ console.error('FAIL', e); chrome.kill(); process.exit(1); });
