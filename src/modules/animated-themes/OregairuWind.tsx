import { useEffect, useRef } from 'react'

const VERTEX = `
attribute vec2 a;
varying vec2 v;
void main() { gl_Position=vec4(a,0.0,1.0); v=vec2((a.x+1.0)*0.5,(1.0-a.y)*0.5); }
`
const FRAGMENT = `
precision mediump float;
varying vec2 v;
uniform sampler2D poster;
uniform vec2 visibleArea, cropOrigin, sceneOrigin, sceneSize;
uniform float time, power;
uniform vec4 regions[6];
uniform vec2 amplitude[6];
void main() {
  vec2 uv=cropOrigin+v*visibleArea;
  vec2 scene=(uv-sceneOrigin)/sceneSize;
  vec2 offset=vec2(0.0);
  float coverage=0.0;
  for (int i=0;i<6;i++) {
    vec4 a=regions[i];
    vec2 local=(scene-a.xy)/a.zw;
    float influence=1.0-smoothstep(0.16,1.0,dot(local,local));
    float tide=sin(time*(0.73+float(i)*0.057)+float(i)*1.67-local.y*0.72);
    offset+=amplitude[i]*tide*influence;
    coverage=max(coverage,influence);
  }
  vec3 art=texture2D(poster,clamp(uv-offset*sceneSize*power,0.0,1.0)).rgb;
  // Keep native-resolution artwork everywhere except the soft wind windows.
  gl_FragColor=vec4(art,smoothstep(0.0,0.42,coverage));
}
`

// Normalized windows only cover the loose hair and garment folds, not faces or hands.
const DAY = [
  [.513,.398,.082,.143,.0048,.0026],
  [.552,.505,.065,.095,.0040,.0022],
  [.574,.683,.078,.113,.0042,.0029],
  [.688,.736,.046,.085,.0032,.0025],
  [.831,.608,.052,.081,.0035,.0022],
  [.828,.738,.057,.080,.0041,.0024],
]
const NIGHT = [
  [.469,.378,.055,.125,.0048,.0021],
  [.462,.485,.055,.082,.0036,.0028],
  [.529,.784,.079,.090,.0042,.0027],
  [.697,.716,.074,.099,.0031,.0022],
  [.824,.697,.061,.089,.0038,.0024],
  [.871,.325,.040,.058,.0035,.0026],
]

// This is the embedding used to compose the portrait WebP, before object-fit:cover.
const PORTRAIT_MAT = [-530 / 740, 315 / 1920, 1344 / 740, 1121 / 1920] as const

/** Used by AnimatedThemeBackdrop for a locally rendered, optional spring-theme wind layer. */
export function OregairuWind({ dark }: { dark: boolean }) {
  const ref=useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const canvas=ref.current
    const img=canvas?.parentElement?.querySelector<HTMLImageElement>('img[data-theme-poster="true"]')
    if (!canvas || !img || typeof ResizeObserver==='undefined') return
    const preference=window.matchMedia('(prefers-reduced-motion: reduce)')
    let dispose: null | (() => void)=null
    let lost=false
    const hide=()=>{ canvas.style.opacity='0'; dispose?.(); dispose=null }
    const mount=()=>{
      hide()
      if (preference.matches || document.hidden || lost || !img.complete || !img.naturalWidth) return
      const gl=canvas.getContext('webgl', {alpha:true, premultipliedAlpha:false, antialias:false, depth:false, stencil:false, powerPreference:'low-power', preserveDrawingBuffer:true})
      if (!gl) return
      const compile=(kind: number,source:string)=>{
        const shader=gl.createShader(kind)
        if (!shader) return null
        gl.shaderSource(shader,source); gl.compileShader(shader)
        if (!gl.getShaderParameter(shader,gl.COMPILE_STATUS)) { gl.deleteShader(shader);return null }
        return shader
      }
      const vertex=compile(gl.VERTEX_SHADER,VERTEX), fragment=compile(gl.FRAGMENT_SHADER,FRAGMENT)
      const program=gl.createProgram(), tex=gl.createTexture(), quad=gl.createBuffer()
      const cleanup=()=>{
        gl.deleteProgram(program);gl.deleteTexture(tex);gl.deleteBuffer(quad);gl.deleteShader(vertex);gl.deleteShader(fragment)
      }
      if (!vertex||!fragment||!program||!tex||!quad) {cleanup();return}
      gl.attachShader(program,vertex);gl.attachShader(program,fragment);gl.linkProgram(program)
      if (!gl.getProgramParameter(program,gl.LINK_STATUS)) {cleanup();return}
      gl.useProgram(program)
      gl.bindBuffer(gl.ARRAY_BUFFER,quad)
      gl.bufferData(gl.ARRAY_BUFFER,new Float32Array([-1,-1,1,-1,-1,1,1,1]),gl.STATIC_DRAW)
      const loc=gl.getAttribLocation(program,'a')
      gl.enableVertexAttribArray(loc);gl.vertexAttribPointer(loc,2,gl.FLOAT,false,0,0)
      gl.bindTexture(gl.TEXTURE_2D,tex)
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR)
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR)
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE)
      gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE)
      try { gl.texImage2D(gl.TEXTURE_2D,0,gl.RGB,gl.RGB,gl.UNSIGNED_BYTE,img) } catch {cleanup();return}
      gl.uniform1i(gl.getUniformLocation(program,'poster'),0)
      const areas=dark?NIGHT:DAY
      gl.uniform4fv(gl.getUniformLocation(program,'regions[0]'),new Float32Array(areas.flatMap(a=>a.slice(0,4))))
      gl.uniform2fv(gl.getUniformLocation(program,'amplitude[0]'),new Float32Array(areas.flatMap(a=>a.slice(4))))
      const portrait=img.naturalWidth < img.naturalHeight
      const transform=portrait ? PORTRAIT_MAT : [0,0,1,1]
      gl.uniform2f(gl.getUniformLocation(program,'sceneOrigin'),transform[0],transform[1])
      gl.uniform2f(gl.getUniformLocation(program,'sceneSize'),transform[2],transform[3])
      gl.uniform1f(gl.getUniformLocation(program,'power'),portrait ? 0.86 : 1)
      const t=gl.getUniformLocation(program,'time')
      let raf=0, last=-1, frame=0
      const started=performance.now()
      let boxWidth=0, boxHeight=0
      const draw=(now:number)=>{
        raf=requestAnimationFrame(draw)
        if (now-last<39) return
        last=now
        const box=img.getBoundingClientRect()
        if (!box.width || !box.height) return
        if (box.width!==boxWidth || box.height!==boxHeight) {
          boxWidth=box.width;boxHeight=box.height
          const imageScale=Math.max(boxWidth/img.naturalWidth,boxHeight/img.naturalHeight)
          const w=boxWidth/(img.naturalWidth*imageScale),h=boxHeight/(img.naturalHeight*imageScale)
          const position=getComputedStyle(img).objectPosition.split(/\s+/).map(s=>s.endsWith('%') ? parseFloat(s)/100 : 0.5)
          const ratio=Math.min(1,1920/boxWidth,1080/boxHeight)
          canvas.width=Math.max(1,Math.round(boxWidth*ratio));canvas.height=Math.max(1,Math.round(boxHeight*ratio))
          gl.viewport(0,0,canvas.width,canvas.height)
          gl.uniform2f(gl.getUniformLocation(program,'visibleArea'),w,h)
          gl.uniform2f(gl.getUniformLocation(program,'cropOrigin'),(1-w)*(position[0]??.5),(1-h)*(position[1]??.5))
        }
        gl.uniform1f(t,(now-started)/1000)
        gl.drawArrays(gl.TRIANGLE_STRIP,0,4)
        if (!frame++) {canvas.style.opacity='1';canvas.dataset.windReady='true'}
      }
      raf=requestAnimationFrame(draw)
      const observer=new ResizeObserver(()=>{boxWidth=0})
      observer.observe(img)
      dispose=()=>{cancelAnimationFrame(raf);observer.disconnect();delete canvas.dataset.windReady;cleanup()}
    }
    const onLost=(e:Event)=>{ e.preventDefault();lost=true;hide() }
    const onRestored=()=>{lost=false;mount()}
    const onPage=()=>{ if (document.hidden) hide(); else mount() }
    img.addEventListener('load',mount)
    preference.addEventListener('change',mount)
    canvas.addEventListener('webglcontextlost',onLost)
    canvas.addEventListener('webglcontextrestored',onRestored)
    document.addEventListener('visibilitychange',onPage)
    mount()
    return ()=>{
      hide()
      img.removeEventListener('load',mount)
      preference.removeEventListener('change',mount)
      canvas.removeEventListener('webglcontextlost',onLost)
      canvas.removeEventListener('webglcontextrestored',onRestored)
      document.removeEventListener('visibilitychange',onPage)
    }
  }, [dark])
  return <canvas ref={ref} aria-hidden="true" data-oregairu-wind="true" className="pointer-events-none absolute inset-0 h-full w-full" style={{opacity:0}} />
}
