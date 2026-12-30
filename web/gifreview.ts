import { parseGIF, decompressFrame } from 'gifuct-js';

type Point = [number, number];
type Draft = (message: string, files: File[]) => Promise<void>;

// GIFs may store only a changed rectangle. Keep the composited frame separate
// from annotations, and restore the previous canvas for disposal mode 3.
function player(bytes: ArrayBuffer) {
  const gif = parseGIF(bytes);
  const { width, height } = gif.lsd;
  const frames = gif.frames.filter(f => 'image' in f);
  if (!frames.length || width * height > 8_000_000 || frames.some(f =>
    f.image.descriptor.width * f.image.descriptor.height > 8_000_000)) throw Error('GIF trống hoặc khung quá lớn.');
  let total = 0;
  const times = frames.map(f => {
    const start = total;
    total += (f.gce?.delay || 10) * 10;
    return start;
  });
  const layer = document.createElement('canvas'), patch = document.createElement('canvas');
  layer.width = width; layer.height = height;
  const ctx = layer.getContext('2d')!;
  let at = -1, dispose = () => {};
  function seek(index: number) {
    if (index < at) {
      ctx.clearRect(0, 0, width, height);
      at = -1; dispose = () => {};
    }
    while (at < index) {
      dispose();
      const f = decompressFrame(frames[++at]!, gif.gct, true);
      const { left, top, width: w, height: h } = f.dims;
      const saved = f.disposalType === 3 ? ctx.getImageData(left, top, w, h) : null;
      dispose = () => {
        if (saved) ctx.putImageData(saved, left, top);
        else if (f.disposalType === 2) ctx.clearRect(left, top, w, h);
      };
      patch.width = w; patch.height = h;
      const g = patch.getContext('2d')!, pixels = g.createImageData(w, h);
      pixels.data.set(f.patch);
      g.putImageData(pixels, 0, 0);
      ctx.drawImage(patch, left, top);
    }
    return layer;
  }
  return { width, height, times, total, seek };
}

type Tool = 'mark' | 'paint' | 'erase' | 'pan' | 'pick';
type Stroke = { tool: Tool; points: Point[]; color: string; size: number };
type Cell = { x:number; y:number; w:number; h:number };

function renderStroke(ctx:CanvasRenderingContext2D, action:Stroke) {
  const {tool,points,color,size} = action;
  if(tool==='mark'){
    ctx.lineJoin=ctx.lineCap='round';
    for(const [ink,w] of [['#281126',size*2],[color,size]] as const){
      ctx.strokeStyle=ink;ctx.lineWidth=w;
      ctx.beginPath();ctx.moveTo(...points[0]!);
      for(const pt of points)ctx.lineTo(...pt);
      ctx.stroke();
    }
    return;
  }
  ctx.fillStyle=color;
  let [x,y]=points[0]!;
  for(const [endX,endY] of points){
    const steps=Math.max(1,Math.abs(endX-x),Math.abs(endY-y));
    for(let i=0;i<=steps;i++){
      const a=Math.round(x+(endX-x)*i/steps)-Math.floor(size/2);
      const b=Math.round(y+(endY-y)*i/steps)-Math.floor(size/2);
      if(tool==='erase')ctx.clearRect(a,b,size,size);
      else ctx.fillRect(a,b,size,size);
    }
    x=endX;y=endY;
  }
}

// Màn hẹp hoặc thấp (điện thoại dọc, ngang): trình xem chiếm cả màn hình, khung ảnh co giãn theo chỗ trống.
const COMPACT='(max-width:760px),(max-height:520px)';
const DIALOG='padding:0;background:#111824;color:#eef6ff;overscroll-behavior:contain;';

export async function reviewSprite(src:string|File,name:string,draft?:Draft) {
  const dialog=document.createElement('dialog');
  const compact=matchMedia(COMPACT);
  // --vvh / --vvtop (app.ts): phần màn hình còn thấy khi bàn phím mở.
  const layout=()=>{dialog.style.cssText=DIALOG+(compact.matches
    ?'border:0;margin:0;position:fixed;inset:var(--vvtop,0px) 0 auto 0;width:100%;max-width:none;height:var(--vvh,100dvh);max-height:none;overflow:hidden'
    :'border:1px solid #384459;border-radius:16px;width:min(960px,97vw);max-height:96dvh;margin:auto')};
  layout();
  const root=document.createElement('div');
  dialog.append(root);
  const ui=root.attachShadow({mode:'open'});
  ui.innerHTML=`
  <style>
    :host{display:block;font:14px system-ui;color-scheme:dark;padding:12px}
    [hidden]{display:none!important}
    header,section,footer{display:flex;align-items:center;flex-wrap:wrap;gap:6px}
    b{flex:1;white-space:nowrap;text-overflow:ellipsis;overflow:hidden}
    button,select,textarea,input{font:inherit;color:inherit;background:#202e40;border:1px solid #394f69;border-radius:8px;padding:8px;box-sizing:border-box;min-height:38px}
    button{cursor:pointer}button:disabled{opacity:.38}
    button:hover,select:focus{border-color:#70dfcb}
    .primary{background:#75e3cb;color:#10232c;font-weight:650}
    small,output,p{color:#b6cbe1;font-variant-numeric:tabular-nums}
    p{margin:7px 0} output{margin-left:auto}
    input[type=number]{width:58px}input[type=color]{width:38px;padding:3px}
    input[type=range]{display:block;width:100%;margin:0;accent-color:#75e3cb}
    article{overflow:auto;max-height:48dvh;background:repeating-conic-gradient(#263347 0 25%,#182434 0 50%) 0/20px 20px;border-radius:9px;margin:8px 0}
    canvas{display:block;image-rendering:pixelated;touch-action:none;cursor:crosshair}
    textarea{width:100%;resize:vertical;margin:8px 0}
    footer{justify-content:flex-end}
    nav{display:flex;gap:5px;overflow:auto}
    nav button{flex-shrink:0;min-width:36px}nav .current{border-color:#75e3cb;color:#75e3cb}
    nav .marked{box-shadow:inset 0 -3px #ffce63}
    nav:empty{display:none}
    article{user-select:none;-webkit-user-select:none;-webkit-touch-callout:none;touch-action:none}
    @media ${COMPACT}{
      :host{box-sizing:border-box;height:100%;display:flex;flex-direction:column;padding:max(8px,env(safe-area-inset-top)) max(10px,env(safe-area-inset-right)) max(8px,env(safe-area-inset-bottom)) max(10px,env(safe-area-inset-left))}
      main{flex:1;min-height:0;display:flex;flex-direction:column;gap:6px;overflow:auto;overscroll-behavior:contain}
      main>*{flex-shrink:0;margin:0!important}
      article{flex:1 0 110px;max-height:none;display:flex;scrollbar-width:none}
      canvas{flex-shrink:0}
      section,footer{gap:6px;flex-wrap:nowrap}
      button,select,input{min-height:42px;padding:6px 8px}
      textarea,input[type=number]{font-size:16px}
      #prev,#next,#undo,#redo,#close{min-width:44px}
      #play{flex:1;max-width:140px}
      #tool{flex:1;min-width:0}
      #speed,#size{max-width:72px;padding-inline:4px}
      #undo span,#redo span{display:none}
      #grid{gap:5px}#grid label{white-space:nowrap}input[type=number]{width:44px;padding:4px}#slice{padding:6px}
      input[type=range]{min-height:32px;padding:0}
      input[type=color]{width:42px}
      p{margin:4px 0;font-size:12px;line-height:1.35}
      output{white-space:nowrap;font-size:12px}
      footer button{flex:1;padding:6px 4px}
      :host(.typing) :is(#status,#grid,nav,#tools,input[type=range]){display:none}
    }
    @media(max-height:520px) and (orientation:landscape){
      #status:not(.error){display:none}
      main:not([hidden]){display:grid;grid-template-columns:minmax(0,1fr) 330px;grid-auto-rows:min-content;margin-top:6px;overflow:hidden auto}
      main>*{grid-column:2;min-width:0}
      article{grid-column:1;grid-row:1/span 12;position:sticky;top:0;height:100%;min-height:0;box-sizing:border-box}
      main{grid-template-rows:repeat(8,min-content) 1fr}
      button,select,input,textarea{min-height:38px}
      input[type=range]{min-height:24px}
    }
  </style>
  <header><b></b><select id="zoom" aria-label="Thu phóng"><option value="1">Vừa ảnh</option><option value="2">2×</option><option value="4">4×</option><option value="8">8×</option><option id="pinched" hidden></option></select><button id="close" aria-label="Đóng">✕</button></header>
  <p id="status">Đang mở…</p>
  <main hidden>
    <section id="grid">
      <label>Cột <input id="cols" type="number" inputmode="numeric" min="1" max="256" value="1"></label>
      <label>Hàng <input id="rows" type="number" inputmode="numeric" min="1" max="256" value="1"></label>
      <button id="slice">Chia lưới</button>
      <label>FPS <input id="fps" type="number" inputmode="numeric" min="1" max="60" value="12"></label>
    </section>
    <article><canvas></canvas></article>
    <section><button id="prev" aria-label="Khung trước">◀</button><button id="play" class="primary">Phát</button><button id="next" aria-label="Khung sau">▶</button>
    <select id="speed" aria-label="Tốc độ"><option>0.25×</option><option>0.5×</option><option selected>1×</option><option>2×</option></select><output></output></section>
    <input type="range" min="1" value="1" aria-label="Khung hình">
    <nav></nav>
    <section id="tools" style="margin-top:8px">
      <select id="tool" aria-label="Công cụ"><option value="mark">✎ Feedback</option><option value="pan">✋ Xem</option><option value="paint">Vẽ pixel</option><option value="erase">Tẩy pixel</option><option value="pick">Hút màu</option></select>
      <input type="color" value="#ffdf50" aria-label="Màu bút">
      <select id="size" aria-label="Cỡ bút"><option>1 px</option><option>2 px</option><option>4 px</option><option>8 px</option><option>16 px</option></select>
      <button id="undo" title="Undo (Ctrl+Z)" aria-label="Undo">↶<span> Undo</span></button><button id="redo" title="Redo (Ctrl+Shift+Z)" aria-label="Redo">↷<span> Redo</span></button>
    </section>
    <textarea rows="2" placeholder="Góp ý cho frame này…"></textarea>
    <footer><button id="save">Tải frame</button><button id="sheet">Xuất sheet</button><button id="submit" class="primary">Đưa vào chat</button></footer>
  </main>`;
  const el=<T extends HTMLElement=HTMLElement>(q:string)=>ui.querySelector<T>(q)!;
  const input=(id:string)=>el<HTMLInputElement>(id);
  const status=el('#status'),canvas=el<HTMLCanvasElement>('canvas'),ctx=canvas.getContext('2d')!;
  const tool=el<HTMLSelectElement>('#tool'),prompt=el<HTMLTextAreaElement>('textarea');
  const range=input('[type=range]'),color=input('[type=color]'),nav=el('nav');
  const marks=new Map<number,Stroke[]>(),future=new Map<number,Stroke[]>(),notes=new Map<number,string>();
  let index=0,cols=1,rows=1,raf=0,playing=false;
  let drag:{id:number;x:number;y:number;left:number;top:number;undone?:Stroke[]}|undefined;
  const drawing=()=>!!drag&&tool.value!=='pan';
  const paths=(i=index)=>marks.get(i)??[];
  const dirty=()=>Array.from(new Set([...marks.keys(),...notes.keys()])).filter(i=>paths(i).length||notes.get(i)?.trim()).sort((a,b)=>a-b);
  const abort=new AbortController();
  function pause(){playing=false;cancelAnimationFrame(raf);el('#play').textContent='Phát'}
  el('b').textContent=name;
  document.body.append(dialog);dialog.showModal();
  compact.addEventListener('change',layout,{signal:abort.signal});
  // Nút Quay lại (điện thoại) đóng trình xem thay vì rời phiên chat.
  history.pushState({spriteview:true},'');
  dialog.onclose=()=>{pause();abort.abort();dialog.remove();if(history.state?.spriteview)history.back()};
  window.addEventListener('popstate',()=>{
    if(history.state?.spriteview)return;
    if(discard())dialog.close();else history.pushState({spriteview:true},'');
  },{signal:abort.signal});
  const discard=()=>!dirty().length||confirm('Bỏ các chỉnh sửa và ghi chú đang mở?');
  dialog.oncancel=e=>{if(!discard())e.preventDefault()};
  el('#close').onclick=()=>{if(discard())dialog.close()};
  try{
    const res=typeof src==='string'?await fetch(src,{signal:abort.signal}):new Response(src);
    if(!res.ok)throw Error('Không đọc được tệp.');
    const blob=await res.blob();
    const gif=blob.type==='image/gif'||/\.gif$/i.test(name)?player(await blob.arrayBuffer()):null;
    const sheet=gif?null:await createImageBitmap(blob);
    if(!dialog.open){sheet?.close();return}
    dialog.addEventListener('close',()=>sheet?.close(),{once:true});
    if(sheet && sheet.width*sheet.height>32_000_000)throw Error('Sheet vượt 32 triệu pixel.');
    el('#grid').hidden=el('#sheet').hidden=!sheet;
    if(gif)tool.querySelectorAll('option').forEach(o=>{if(!['mark','pan'].includes(o.value))o.remove()});
    el('#submit').hidden=!draft;
    const count=()=>gif?.times.length??cols*rows;
    const fps=()=>Math.min(60,Math.max(1,input('#fps').valueAsNumber||12));
    const time=(i:number)=>gif?gif.times[i]!:Math.round(1000*i/fps());
    function cell(i:number):Cell{
      if(gif)return {x:0,y:0,w:gif.width,h:gif.height};
      const col=i%cols,row=Math.floor(i/cols);
      const left=(v:number)=>Math.round(v*sheet!.width/cols);
      const top=(v:number)=>Math.round(v*sheet!.height/rows);
      return {x:left(col),y:top(row),w:left(col+1)-left(col),h:top(row+1)-top(row)};
    }
    function render(i:number,out:HTMLCanvasElement,feedback:boolean){
      const {x,y,w,h}=cell(i);
      if(out.width!==w)out.width=w;
      if(out.height!==h)out.height=h;
      const g=out.getContext('2d')!;
      g.clearRect(0,0,w,h);
      if(gif)g.drawImage(gif.seek(i),0,0);
      else g.drawImage(sheet!,x,y,w,h,0,0,w,h);
      for(const stroke of paths(i))if(stroke.tool!=='mark')renderStroke(g,stroke);
      if(feedback)for(const stroke of paths(i))if(stroke.tool==='mark')renderStroke(g,stroke);
    }
    function update(){
      el<HTMLButtonElement>('#undo').disabled=!paths().length;
      el<HTMLButtonElement>('#redo').disabled=!future.get(index)?.length;
      el('output').textContent=(index+1)+' / '+count()+' · '+time(index)+' ms';
      range.value=String(index+1);
      const annotated=dirty();
      el('#submit').textContent=annotated.length?'Đưa vào chat ('+annotated.length+')':'Đưa vào chat';
      const btn=nav.children[index];btn?.classList.toggle('marked',annotated.includes(index));
    }
    function draw(){render(index,canvas,true);update()}
    function show(n:number){
      if(drawing())return;
      nav.children[index]?.classList.remove('current');
      index=(n+count())%count();
      prompt.value=notes.get(index)??'';
      const btn=nav.children[index];btn?.classList.add('current');
      if(btn&&!playing)nav.scrollLeft=btn.getBoundingClientRect().left-nav.getBoundingClientRect().left+nav.scrollLeft-nav.clientWidth/2+18;
      draw();
    }
    function reset(){
      marks.clear();future.clear();notes.clear();range.max=String(count());nav.replaceChildren();
      if(sheet)for(let i=0;i<count();i++){
        const b=document.createElement('button');b.textContent=String(i+1);b.onclick=()=>{pause();show(i)};nav.append(b);
      }
      show(0);
    }
    el('#slice').onclick=()=>{
      pause();
      const c=input('#cols').valueAsNumber,r=input('#rows').valueAsNumber;
      if(!Number.isInteger(c)||!Number.isInteger(r)||c<1||r<1||c*r>1024||c>sheet!.width||r>sheet!.height){
        status.className='error';status.textContent='Chọn lưới hợp lệ, tối đa 1024 khung.';return;
      }
      if(c===cols&&r===rows)return;
      if(!discard()){input('#cols').value=String(cols);input('#rows').value=String(rows);return}
      cols=c;rows=r;status.className='';reset();fit();status.textContent='Lưới '+cols+' × '+rows+' · '+canvas.width+' × '+canvas.height+' px mỗi ô. Vạch vàng đánh dấu khung đã sửa.';
    };
    input('#fps').onchange=()=>{pause();input('#fps').value=String(fps());update()};
    function step(d:number){pause();show(index+d)}
    el('#prev').onclick=()=>step(-1);el('#next').onclick=()=>step(1);
    range.oninput=()=>{pause();show(Number(range.value)-1)};
    el('#play').onclick=()=>{
      if(playing)return pause();
      playing=true;el('#play').textContent='Dừng';
      const start=performance.now(),offset=time(index),rate=fps(),total=gif?.total??count()*1000/rate;
      let last=start,clock=offset;
      function tick(now:number){
        if(!playing)return;
        clock=(clock+Math.max(0,now-last)*parseFloat(el<HTMLSelectElement>('#speed').value))%total;last=now;
        const end=gif?gif.times.findIndex(t=>t>clock):0;
        const frame=gif?(end<0?count()-1:end-1):Math.floor(clock*rate/1000);
        if(frame!==index)show(frame);
        raf=requestAnimationFrame(tick);
      }
      raf=requestAnimationFrame(tick);
    };
    function history(redo:boolean){
      pause();if(drawing())return;
      const a=paths(),b=future.get(index)??[];
      const stroke=(redo?b:a).pop();
      if(!stroke)return;
      (redo?a:b).push(stroke);marks.set(index,a);future.set(index,b);draw();
    }
    el('#undo').onclick=()=>history(false);el('#redo').onclick=()=>history(true);
    dialog.onkeydown=e=>{
      if(ui.activeElement?.matches('input,textarea,select'))return;
      const k=e.key.toLowerCase();
      if((e.ctrlKey||e.metaKey)&&(k==='z'||k==='y')){
        e.preventDefault();e.stopPropagation();history(k==='y'||e.shiftKey);
      }else if(['ArrowLeft','ArrowRight',' '].includes(e.key)){
        e.preventDefault();e.stopPropagation();
        if(k===' ')el('#play').click();else step(k==='ArrowLeft'?-1:1);
      }
    };
    const view=el('article');
    let zoom=1;
    const zoomBox=el<HTMLSelectElement>('#zoom'),pinched=el<HTMLOptionElement>('#pinched');
    function fit(){
      const room=compact.matches?view.clientHeight:window.innerHeight*.36;
      const fitWidth=Math.min(view.clientWidth,room*canvas.width/canvas.height);
      canvas.style.width=Math.max(1,fitWidth*zoom)+'px';canvas.style.margin='auto';
    }
    window.addEventListener('resize',fit,{signal:abort.signal});
    // Trên điện thoại chiều cao khung ảnh đổi theo bàn phím và các hàng nút, không chỉ theo cửa sổ.
    const sized=new ResizeObserver(()=>{if(compact.matches)fit()});
    sized.observe(view);abort.signal.addEventListener('abort',()=>sized.disconnect());

    // Điểm ảnh (tỉ lệ 0..1) đang nằm dưới một điểm trên màn hình.
    function anchor(x:number,y:number):Point{
      const r=canvas.getBoundingClientRect();
      return [Math.min(1,Math.max(0,(x-r.left)/r.width)),Math.min(1,Math.max(0,(y-r.top)/r.height))];
    }
    function zoomTo(value:number,x:number,y:number,at=anchor(x,y)){
      zoom=Math.min(16,Math.max(1,value));if(zoom<1.05)zoom=1;
      fit();
      const r=canvas.getBoundingClientRect();
      view.scrollLeft+=r.left+at[0]*r.width-x;view.scrollTop+=r.top+at[1]*r.height-y;
      const preset=Array.from(zoomBox.options).find(o=>o!==pinched&&Number(o.value)===zoom);
      if(!preset)pinched.textContent=pinched.value=zoom.toFixed(1)+'×';
      (preset??pinched).selected=true;
    }
    const middle=():Point=>{const r=view.getBoundingClientRect();return [r.left+r.width/2,r.top+r.height/2]};
    zoomBox.onchange=()=>zoomTo(parseFloat(zoomBox.value),...middle());
    const cursor=()=>{canvas.style.cursor=tool.value==='pan'?'grab':'crosshair'};
    tool.onchange=()=>{if(tool.value!=='pan')pause();cursor()};
    function point(e:PointerEvent):Point{
      const r=canvas.getBoundingClientRect();
      return [Math.min(canvas.width-1,Math.max(0,Math.floor((e.clientX-r.left)*canvas.width/r.width))),
        Math.min(canvas.height-1,Math.max(0,Math.floor((e.clientY-r.top)*canvas.height/r.height)))];
    }
    // Hai ngón: chụm để phóng, kéo để dời, ở mọi công cụ. Một ngón: vẽ, hoặc kéo ảnh khi chọn Xem.
    const touches=new Map<number,Point>();
    let pinch:{dist:number;zoom:number;at:Point}|undefined,tap={t:0,x:0,y:0};
    const pair=()=>{
      const [a,b]=[...touches.values()] as [Point,Point];
      return {x:(a[0]+b[0])/2,y:(a[1]+b[1])/2,dist:Math.hypot(a[0]-b[0],a[1]-b[1])||1};
    };
    view.onpointerdown=e=>{
      if(e.button!==0)return;
      if(e.pointerType==='touch'){
        touches.set(e.pointerId,[e.clientX,e.clientY]);
        view.setPointerCapture(e.pointerId);
        if(touches.size===2){
          // Ngón đầu đã lỡ vẽ một nét: bỏ nét đó, trả lại Redo.
          if(drawing()){
            paths().pop();
            if(drag!.undone)future.set(index,drag!.undone);
            draw();
          }
          drag=undefined;tap.t=0;
          const m=pair();pinch={dist:m.dist,zoom,at:anchor(m.x,m.y)};
        }
        if(touches.size>1)return;
      }
      if(drag||(e.target!==canvas&&(tool.value!=='pan'||e.pointerType!=='touch')))return;
      if(tool.value!=='pan')pause();
      if(tool.value==='pick'){
        render(index,canvas,false);
        color.value='#'+Array.from(ctx.getImageData(...point(e),1,1).data.slice(0,3),v=>v.toString(16).padStart(2,'0')).join('');
        tool.value='paint';draw();return;
      }
      drag={id:e.pointerId,x:e.clientX,y:e.clientY,left:view.scrollLeft,top:view.scrollTop,undone:future.get(index)};
      view.setPointerCapture(e.pointerId);
      if(tool.value==='pan')return;
      const size=parseInt(el<HTMLSelectElement>('#size').value);
      const stroke:Stroke={tool:tool.value as Tool,points:[point(e)],color:color.value,
        size:tool.value==='mark'?Math.max(size,canvas.width/240):size};
      marks.set(index,[...paths(),stroke]);future.delete(index);draw();
    };
    view.onpointermove=e=>{
      if(touches.has(e.pointerId))touches.set(e.pointerId,[e.clientX,e.clientY]);
      if(pinch){
        if(touches.size===2){const m=pair();zoomTo(pinch.zoom*m.dist/pinch.dist,m.x,m.y,pinch.at)}
        return;
      }
      if(!drag||drag.id!==e.pointerId)return;
      if(tool.value==='pan'){
        view.scrollLeft=drag.left+drag.x-e.clientX;view.scrollTop=drag.top+drag.y-e.clientY;return;
      }
      const path=paths().at(-1)?.points;if(!path)return;
      const pt=point(e),prev=path.at(-1)!;
      if(pt[0]!==prev[0]||pt[1]!==prev[1]){path.push(pt);draw()}
    };
    view.onpointerup=e=>{
      // Chạm đúp khi đang Xem: phóng 4× vào chỗ chạm, chạm đúp lần nữa thì về vừa ảnh.
      if(e.pointerType!=='touch'||tool.value!=='pan'||!drag||Math.hypot(e.clientX-drag.x,e.clientY-drag.y)>10)return;
      if(e.timeStamp-tap.t<300&&Math.hypot(e.clientX-tap.x,e.clientY-tap.y)<30){
        tap.t=0;zoomTo(zoom>1?1:4,e.clientX,e.clientY);
      }else tap={t:e.timeStamp,x:e.clientX,y:e.clientY};
    };
    view.onlostpointercapture=e=>{
      touches.delete(e.pointerId);
      // Hết chụm khi nhấc cả hai ngón, để ngón còn lại không vẽ nhầm.
      if(!touches.size)pinch=undefined;
      if(drag?.id===e.pointerId)drag=undefined;
    };
    prompt.onfocus=()=>{pause();root.classList.add('typing')};prompt.onblur=()=>root.classList.remove('typing');
    prompt.oninput=()=>{notes.set(index,prompt.value);update()};
    const prefix=name.replace(/\.[^.]+$/,'');
    function download(out:HTMLCanvasElement,filename:string){
      out.toBlob(async blob=>{
        if(!blob){status.textContent='Không tạo được PNG.';return}
        // Điện thoại: bảng chia sẻ của máy có mục lưu vào Ảnh; app cài trên iOS không tải tệp trực tiếp được.
        const data={files:[new File([blob],filename,{type:'image/png'})]};
        if(matchMedia('(pointer:coarse)').matches&&navigator.canShare?.(data)){
          try{await navigator.share(data);return}
          catch(e){if((e as Error).name==='AbortError')return}
        }
        const a=document.createElement('a');a.download=filename;a.href=URL.createObjectURL(blob);a.click();
        setTimeout(()=>URL.revokeObjectURL(a.href),60000);
      });
    }
    el('#save').onclick=()=>{pause();download(canvas,prefix+'-frame-'+(index+1)+'.png')};
    el('#sheet').onclick=()=>{
      pause();if(!sheet)return;
      const out=document.createElement('canvas'),tile=document.createElement('canvas');
      out.width=sheet.width;out.height=sheet.height;
      const g=out.getContext('2d')!;g.drawImage(sheet,0,0);
      for(const i of dirty()){
        if(!paths(i).some(s=>s.tool!=='mark'))continue;
        const {x,y,w,h}=cell(i);render(i,tile,false);g.clearRect(x,y,w,h);g.drawImage(tile,x,y);
      }
      download(out,prefix+'-edited.png');
    };
    const submit=el<HTMLButtonElement>('#submit');
    submit.onclick=async()=>{
      pause();if(!draft)return;
      const ids=dirty();
      if(!ids.length){prompt.focus();return}
      const files:File[]=[],lines=[name+(sheet?' · lưới '+cols+'×'+rows+' · '+fps()+' FPS':'')+' · frame tính từ 1'];
      const tile=document.createElement('canvas');
      el('main').inert=true;
      try{
        for(const i of ids){
          const {x,y,w,h}=cell(i);
          const regions=paths(i).map(s=>{
            let l=w,t=h,r=0,b=0;
            for(const [a,d] of s.points){l=Math.min(l,a);t=Math.min(t,d);r=Math.max(r,a);b=Math.max(b,d)}
            return s.tool+' ['+[l,t,r,b].join(',')+']';
          });
          lines.push('Frame '+(i+1)+'/'+count()+' · '+time(i)+' ms · '+w+'×'+h+(sheet?' · gốc ô ('+x+','+y+')':''),
            regions.length?'Vùng trong ô (x1,y1,x2,y2) '+regions.join(' | '):'',notes.get(i)?.trim()??'');
          render(i,tile,true);
          const blob=await new Promise<Blob|null>(resolve=>tile.toBlob(resolve));
          if(!blob)throw Error('Không xuất được ảnh.');
          if(!dialog.open)return;
          files.push(new File([blob],prefix+'-frame-'+(i+1)+'.png',{type:'image/png'}));
        }
        await draft(lines.filter(Boolean).join('\n'),files);
        dialog.close();
      }catch(e){status.className='error';status.textContent=String(e)}
      finally{el('main').inert=false}
    };
    if(compact.matches)tool.value='pan';
    cursor();
    el('main').hidden=false;reset();fit();
    if(gif&&compact.matches&&count()>1)el('#play').click();
    status.textContent=compact.matches?'Chụm hai ngón hoặc chạm đúp để phóng. Chọn ✎ Feedback để khoanh vùng.':sheet?'Nhập số cột và hàng rồi chia lưới. Feedback không ghi vào sheet PNG.':'Khoanh vùng và ghi chú trên từng frame. Undo/Redo áp dụng cho khung đang chọn.';
  }catch(e){status.className='error';status.textContent='Không mở được ảnh. '+String(e)}
}
