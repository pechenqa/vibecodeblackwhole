
(function(){
'use strict';

/* ══════════════════════════════════════════════════════════════
   ЧЁРНАЯ ДЫРА · метрика Шварцшильда · чистый WebGL2 (без зависимостей)
   ──────────────────────────────────────────────────────────────
   Рендер: 1 полноэкранный фрагментный шейдер трассирует геодезические
   фотонов в плоскости «экран-камера» (метрика Шварцшильда), затем
   пост-обработка: bright-pass → разделимый гаусс (H/V) → ACES + зерно.
   ══════════════════════════════════════════════════════════════ */

const $ = id => document.getElementById(id);
const cv = $('gl'), errBox = $('err');
function fail(msg, hint){
  errBox.textContent = '';
  const a = document.createElement('div'); a.textContent = msg; errBox.appendChild(a);
  if(hint){ const b = document.createElement('div'); b.innerHTML = hint; errBox.appendChild(b); }
  errBox.style.display = 'grid';
}
const clamp = (v,a,b) => v<a?a:(v>b?b:v);

/* ── Пресеты качества: число шагов интегрирования + масштаб рендера ── */
const QUAL = {
  low : { steps:180, dprCap:1.25, blurR:1.00, passes:1 },
  med : { steps:300, dprCap:1.50, blurR:1.35, passes:2 },
  high: { steps:460, dprCap:1.50, blurR:1.80, passes:2 }
};

/* ── Значения по умолчанию (и для кнопки Reset) ── */
const DEF = { rs:1.0, tilt:12, theta:0.62, dist:13.5, spin:1.0, ri:2.6,
              t0:10000, dop:1.0, bloom:1, bls:0.55, exp:1.15, grain:0.035, q:'med' };
const S = Object.assign({}, DEF);
const FOV = 0.42;                       // tan(halfFovY) ≈ 45° по вертикали

/* ── Состояние WebGL ── */
let gl = null, HDR = false, W = 1, H = 1, BW = 1, BH = 1;
const P = {};                            // программы: P.scene, P.bright, P.blur, P.comp
const rt = { scene:null, bright:null, ping:null, pong:null };
let blackTex = null;

/* ── Создание/компиляция шейдеров ── */
function compile(type, src, tag){
  const s = gl.createShader(type);
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if(!gl.getShaderParameter(s, gl.COMPILE_STATUS)){
    const log = gl.getShaderInfoLog(s) || '';
    console.error('[' + tag + ']\n' + log);
    fail('Ошибка компиляции шейдера «' + tag + '»:\n\n' + log);
    throw new Error('shader ' + tag);
  }
  return s;
}
function program(vsId, fsId){
  const p = gl.createProgram();
  gl.attachShader(p, compile(gl.VERTEX_SHADER,   $(vsId).textContent, vsId));
  gl.attachShader(p, compile(gl.FRAGMENT_SHADER, $(fsId).textContent, fsId));
  gl.linkProgram(p);
  if(!gl.getProgramParameter(p, gl.LINK_STATUS)){
    const log = gl.getProgramInfoLog(p) || '';
    console.error(log); fail('Ошибка линковки программы:\n\n' + log);
    throw new Error('link');
  }
  p.u = {};                                // кэш локаций uniform
  return p;
}
/* Локация кэшируется; null (шейдер оптимизировал uniform) молча пропускаем */
function U(pr, name){
  if(!(name in pr.u)) pr.u[name] = gl.getUniformLocation(pr, name);
  return pr.u[name];
}
function u1f(pr,n,v){ const l=U(pr,n); if(l!==null) gl.uniform1f(l,v); }
function ui(pr,n,v){ const l=U(pr,n); if(l!==null) gl.uniform1i(l,v); }
function u2f(pr,n,x,y){ const l=U(pr,n); if(l!==null) gl.uniform2f(l,x,y); }
function u3f(pr,n,x,y,z){ const l=U(pr,n); if(l!==null) gl.uniform3f(l,x,y,z); }
function uTex(pr,n,t,unit){
  const l = U(pr,n); if(l===null) return;
  gl.activeTexture(gl.TEXTURE0 + unit);
  gl.bindTexture(gl.TEXTURE_2D, t);
  gl.uniform1i(l, unit);
}

/* ── Render-target (текстура + FBO) ── */
function makeRT(w, h){
  const t = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, t);
  if(HDR){
    gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA16F,w,h,0,gl.RGBA,gl.HALF_FLOAT,null);
  }else{
    gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA8,w,h,0,gl.RGBA,gl.UNSIGNED_BYTE,null);
  }
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  const f = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, f);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
  return { f:f, t:t, w:w, h:h };
}
function killRT(o){ if(o){ gl.deleteTexture(o.t); gl.deleteFramebuffer(o.f); } }

/* ── Адаптивный размер канваса: devicePixelRatio зажат до 1.5 ── */
function resize(){
  const cap = QUAL[S.q].dprCap;
  const dpr = Math.min(window.devicePixelRatio || 1, 1.5, cap);
  const w = Math.max(2, Math.round(cv.clientWidth  * dpr));
  const h = Math.max(2, Math.round(cv.clientHeight * dpr));
  if(w === W && h === H && rt.scene) return;
  W = w; H = h;
  BW = Math.max(2, W >> 1); BH = Math.max(2, H >> 1);
  cv.width = W; cv.height = H;
  killRT(rt.scene); killRT(rt.bright); killRT(rt.ping); killRT(rt.pong);
  rt.scene  = makeRT(W,  H);
  rt.bright = makeRT(BW, BH);
  rt.ping   = makeRT(BW, BH);
  rt.pong   = makeRT(BW, BH);
}

/* ══════════════════════════ КАМЕРА ══════════════════════════
   Сферические координаты вокруг ЧД: azimut = S.theta, высота = S.tilt°.
   Базис строится ортонормально: fwd = −C/|C|,  right = norm(fwd × up_world),
   up = right × fwd.  Именно этот базис уходит в шейдер (uCamPos/Right/Up/Fwd). */
function camBasis(){
  const el = S.tilt * Math.PI/180, az = S.theta, cp = Math.cos(el), R = Math.max(S.dist, 2.5);
  const cx = R*cp*Math.sin(az), cy = R*Math.sin(el), cz = R*cp*Math.cos(az);

  let fx = -cx/R, fy = -cy/R, fz = -cz/R;            // направление взгляда на ЧД
  let rx = -fz, ry = 0, rz = fx;                     // fwd × (0,1,0)
  const rl = Math.hypot(rx, rz) || 1;                // = cos(el); защита при el→±90°
  rx /= rl; rz /= rl;
  const ux = ry*fz - rz*fy, uy = rz*fx - rx*fz, uz = rx*fy - ry*fx;  // right × fwd

  return { cx:cx, cy:cy, cz:cz, fx:fx, fy:fy, fz:fz, rx:rx, ry:ry, rz:rz,
           ux:ux, uy:uy, uz:uz };
}

/* ══════════════════════════ КАДР ══════════════════════════ */
let tStart = performance.now(), tPrev = tStart;
let frames = 0, fpsT = tStart;

function frame(now){
  const t = (now - tStart) / 1000;

  resize();
  const cam = camBasis();
  const steps = QUAL[S.q].steps;

  /* ── 1. Сцена: геодезические фотоны ── */
  gl.useProgram(P.scene);
  gl.bindFramebuffer(gl.FRAMEBUFFER, rt.scene.f);
  gl.viewport(0, 0, W, H);
  u2f(P.scene,'uRes', W, H);
  u1f(P.scene,'uTime', t);
  u3f(P.scene,'uCamPos', cam.cx, cam.cy, cam.cz);
  u3f(P.scene,'uCamRight', cam.rx, cam.ry, cam.rz);
  u3f(P.scene,'uCamUp',    cam.ux, cam.uy, cam.uz);
  u3f(P.scene,'uCamFwd',   cam.fx, cam.fy, cam.fz);
  u1f(P.scene,'uFov', FOV);
  u1f(P.scene,'uRS', S.rs);
  ui(P.scene,'uSteps', steps);
  u1f(P.scene,'uDiskIn',  Math.max(S.ri, S.rs*1.02));
  u1f(P.scene,'uDiskOut', Math.max(12.0*S.rs, S.ri*2.5));   // внешний край: ~12 rs
  u1f(P.scene,'uDiskSpin', S.spin);
  u1f(P.scene,'uT0', S.t0);
  u1f(P.scene,'uBeaming', S.dop);
  u1f(P.scene,'uExposure', S.exp);
  // «бесконечность» — за диском, но достаточно далеко, чтобы отстрел корректен
  u1f(P.scene,'uEscapeR', Math.max(24*S.rs, S.dist*1.06 + 4));
  gl.drawArrays(gl.TRIANGLES, 0, 3);

  /* ── 2. Пост-обработка ── */
  let bloomTex = blackTex;
  if(S.bloom){
    /* bright-pass с порогом ~0.8 в полуразрешение */
    gl.useProgram(P.bright);
    gl.bindFramebuffer(gl.FRAMEBUFFER, rt.bright.f);
    gl.viewport(0, 0, BW, BH);
    uTex(P.bright,'uTex', rt.scene.t, 0);
    u2f(P.bright,'uRes', W, H);
    u1f(P.bright,'uThresh', 0.8);
    u1f(P.bright,'uKnee', 0.35);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    /* разделимый гаусс: N проходов H+V, каждый — src -> ping -> pong */
    const q = QUAL[S.q];
    let src = rt.bright;
    for(let i=0;i<q.passes;i++){
      const rad = q.blurR * (i===0 ? 1.0 : 2.1);
      // горизонтальный проход
      gl.useProgram(P.blur);
      gl.bindFramebuffer(gl.FRAMEBUFFER, rt.ping.f);
      gl.viewport(0, 0, BW, BH);
      uTex(P.blur,'uTex', src.t, 0);
      u1f(P.blur,'uRadius', rad);
      u2f(P.blur,'uDir', 1.0/BW, 0.0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      // вертикальный проход
      gl.useProgram(P.blur);
      gl.bindFramebuffer(gl.FRAMEBUFFER, rt.pong.f);
      gl.viewport(0, 0, BW, BH);
      uTex(P.blur,'uTex', rt.ping.t, 0);
      u1f(P.blur,'uRadius', rad);
      u2f(P.blur,'uDir', 0.0, 1.0/BH);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      src = rt.pong;
    }
    bloomTex = src.t;
  }
  // если bloom выключен — композитит просто чёрную карту (вклад 0)

  /* ── 3. Композит в экран: ACES + bloom + зерно + виньетка ── */
  gl.useProgram(P.comp);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.viewport(0, 0, W, H);
  uTex(P.comp,'uScene', rt.scene.t, 0);
  uTex(P.comp,'uBloom', bloomTex, 1);
  u2f(P.comp,'uRes', W, H);
  u1f(P.comp,'uBloomStrength', S.bls);
  u1f(P.comp,'uExposure', S.exp);
  u1f(P.comp,'uGrain', S.grain);
  u1f(P.comp,'uTime', t);
  gl.drawArrays(gl.TRIANGLES, 0, 3);

  /* ── FPS ── */
  frames++;
  if(now - fpsT >= 500){
    const fps = Math.round(frames*1000/(now - fpsT));
    $('fpsv').textContent = fps;
    $('res').textContent = W + '×' + H + 'px · ' + steps + ' шагов';
    frames = 0; fpsT = now;
  }
  tPrev = now;
  requestAnimationFrame(frame);
}


/* ═════════════════════════ УПРАВЛЕНИЕ КАМЕРОЙ ═════════════════════════ */
const ptrs = new Map();
let dragging = false, lastX = 0, lastY = 0, pinchD = 0;

function pinchDist(){
  const a = [...ptrs.values()];
  return Math.hypot(a[0].x - a[1].x, a[0].y - a[1].y);
}
cv.addEventListener('pointerdown', e=>{
  cv.setPointerCapture(e.pointerId);
  ptrs.set(e.pointerId, {x:e.clientX, y:e.clientY});
  if(ptrs.size === 1){ dragging = true; lastX = e.clientX; lastY = e.clientY; }
  else if(ptrs.size === 2){ dragging = false; pinchD = pinchDist(); }
});
cv.addEventListener('pointermove', e=>{
  if(!ptrs.has(e.pointerId)) return;
  ptrs.set(e.pointerId, {x:e.clientX, y:e.clientY});
  if(ptrs.size >= 2){                                     // пинч-зум
    const d = pinchDist();
    if(pinchD > 0 && d > 0) S.dist = clamp(S.dist*(pinchD/d), 4.0, 60.0);
    pinchD = d;
  }else if(dragging){                                     // орбита: азимут + наклон
    const dx = e.clientX - lastX, dy = e.clientY - lastY;
    lastX = e.clientX; lastY = e.clientY;
    S.theta += dx*0.0045;
    S.tilt   = clamp(S.tilt - dy*0.25, -84, 84);          // инверсия Y: вверх = камера выше
  }
});
function endPtr(e){
  ptrs.delete(e.pointerId);
  if(ptrs.size === 0) dragging = false;
  else if(ptrs.size === 1){ const p = [...ptrs.values()][0]; lastX = p.x; lastY = p.y; dragging = true; }
}
cv.addEventListener('pointerup', endPtr);
cv.addEventListener('pointercancel', endPtr);
cv.addEventListener('wheel', e=>{
  e.preventDefault();
  S.dist = clamp(S.dist*Math.exp(e.deltaY*0.0011), 4.0, 60.0);
  syncUI();
}, {passive:false});

/* ═════════════════════════ UI: слайдеры, качество, reset ═════════════════════════ */


function syncUI(){
  // синхронизируем И подписи, И сами элементы управления (важно после doReset)
  $('rs').value = S.rs; $('tilt').value = S.tilt; $('spd').value = S.spin;
  $('ri').value = S.ri; $('t0').value = S.t0; $('dop').value = S.dop;
  $('bls').value = S.bls; $('exp').value = S.exp;
  $('v_rs').textContent   = S.rs.toFixed(2);
  $('v_tilt').textContent = Math.round(S.tilt) + '°';
  $('v_spd').textContent  = S.spin.toFixed(2);
  $('v_ri').textContent   = S.ri.toFixed(2);
  $('v_t').textContent    = Math.round(S.t0) + ' K';
  $('v_bl').textContent   = S.bls.toFixed(2);
  $('v_exp').textContent  = S.exp.toFixed(2);
  $('v_dop').textContent  = S.dop.toFixed(2);
}
function bindRange(id, key){
  $(id).addEventListener('input', ()=>{ S[key] = parseFloat($(id).value); syncUI(); });
}
function setQ(v){ S.q = v; $('q').value = v; }
function togglePanel(){
  const p = $('panel'), h = $('hint');
  const on = p.style.display !== 'none';
  p.style.display = on ? 'none' : '';
  h.style.display = on ? 'none' : '';
}
function doReset(){
  Object.assign(S, DEF);
  syncUI();
  $('q').value = S.q;
  $('bloom').checked = !!S.bloom;
}

/* ═════════════════════════ ИНИЦИАЛИЗАЦИЯ ═════════════════════════ */
function init(){
  try{
    gl = cv.getContext('webgl2', {
      antialias:false, alpha:false, depth:false, stencil:false,
      premultipliedAlpha:false, powerPreference:'high-performance'
    });
  }catch(e){ /* gl остаётся null — обработаем ниже */ }

  if(!gl){
    fail('WebGL2 не доступен.\nОбновите браузер или включите аппаратное ускорение.',
         'Требуется <b>WebGL 2.0</b>: float-буферы и шейдеры 300 es.');
    return;
  }

  // HDR-буфер сцены: RGBA16F. EXT_color_buffer_float (или half_float) делает
  // такой формат окрашиваемым; LINEAR-фильтрация half-float в WebGL2 — базовая.
  const ext = gl.getExtension('EXT_color_buffer_float') ||
              gl.getExtension('EXT_color_buffer_half_float');
  HDR = !!ext;

  // Чёрная карта-заглушка: при выключенном bloom вклад в композите равен нулю
  blackTex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, blackTex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE,
                new Uint8Array([0,0,0,255]));
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

  P.scene  = program('vs', 'fsScene');
  P.bright = program('vsUV', 'fsBright');
  P.blur   = program('vsUV', 'fsBlur');
  P.comp   = program('vsUV', 'fsComp');
  if(!P.scene){
    fail('Не удалось скомпилировать шейдеры.\nОтладочный лог — в консоли (F12).',
         'Смотрите вкладку <b>Console</b>.');
    return;
  }

  // ── контролы ──
  bindRange('rs','rs'); bindRange('tilt','tilt'); bindRange('spd','spin');
  bindRange('ri','ri'); bindRange('t0','t0');     bindRange('bls','bls');
  bindRange('exp','exp'); bindRange('dop','dop');
  $('bloom').addEventListener('change', ()=>{ S.bloom = $('bloom').checked ? 1 : 0; });
  $('q').addEventListener('change', ()=>{ setQ($('q').value); });
  $('reset').addEventListener('click', doReset);
  $('hide').addEventListener('click', togglePanel);
  syncUI();

  window.addEventListener('keydown', e=>{
    if(e.target && e.target.tagName === 'INPUT') return;
    const k = e.key.toLowerCase();
    if(k === 'h') togglePanel();
    else if(k === 'r') doReset();
    else if(k === '1') setQ('low');
    else if(k === '2') setQ('med');
    else if(k === '3') setQ('high');
  });
  window.addEventListener('resize', resize);
  cv.addEventListener('webglcontextlost', e=>{
    e.preventDefault();
    fail('Контекст WebGL потерян.\nПерезагрузите страницу (F5).', 'Нажмите <b>F5</b>.');
  });

  resize();
  tStart = performance.now(); tPrev = tStart; fpsT = tStart;
  requestAnimationFrame(frame);
}
init();

})();
