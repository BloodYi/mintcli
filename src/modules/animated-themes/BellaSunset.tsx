import { useEffect, useRef } from 'react';
import type { CSSProperties } from 'react';

// Wallpaper Engine 2803094359, illustration by 咕咕咕固体胶.
// The packed map stores the original iris, depth and hair masks in RGB order.
const VERTEX = `#version 300 es
out vec2 uv;
void main() {
  vec2 p = vec2(gl_VertexID == 1 ? 2. : 0., gl_VertexID == 2 ? 2. : 0.);
  uv = vec2(p.x, 1. - p.y);
  gl_Position = vec4(p * 2. - 1., 0., 1.);
}`;
const FRAGMENT = `#version 300 es
precision highp float;
in vec2 uv;
uniform sampler2D art, masks;
uniform vec3 motion;
out vec4 color;
void main() {
  float t = motion.z;
  vec2 p = (uv - .5) * .984 + .5;
  float depth = texture(masks,p).g;
  p -= (.004 * motion.xy + .002 * vec2(sin(.53*t),cos(.69*t))) * (depth - .4);
  vec3 m = texture(masks,p).rgb;
  float wind = sin(t*1.65 + p.y*7.0 - p.x*5.) + .35*sin(t*2.7 + p.y*14.);
  p.x += m.b * (.00045 + .003*smoothstep(.22,.74,p.y)) * wind;
  p -= m.r * .0016 * motion.xy;
  color = texture(art,p);
}`;

async function loadTexture(url: string) {
  const image = new Image();
  image.src = url;
  await image.decode();
  return image;
}

/** AnimatedThemeBackdrop uses the original sunset masks over a static fallback. */
export function BellaSunset({ src, style, subtle }: { src: string; style: CSSProperties; subtle: boolean }) {
  // Keep the renderer local to the mounted wallpaper so switching themes releases its resources.
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas || !window.WebGL2RenderingContext) return;
    const gl = canvas.getContext('webgl2', { antialias: false, powerPreference: 'low-power' });
    if (!gl) return;
    const program = gl.createProgram();
    if (!program) return;
    const textures: WebGLTexture[] = [];
    let disposed = false;
    let frame = 0;
    let x = 0, y = 0, targetX = 0, targetY = 0;
    function move(event: PointerEvent) {
      targetX = event.clientX / window.innerWidth * 2 - 1;
      targetY = event.clientY / window.innerHeight * 2 - 1;
    }
    function reset() {
      targetX = targetY = 0;
    }
    function stop() {
      cancelAnimationFrame(frame);
      canvas?.style.setProperty('opacity', '0');
    }
    canvas.style.opacity = '0';
    canvas.addEventListener('webglcontextlost', stop);
    async function start() {
      const images = await Promise.all([loadTexture(src), loadTexture(import.meta.env.BASE_URL + 'themes/bellaSunset-map.png')]);
      if (disposed || !gl || !canvas || !program || gl.isContextLost()) return;
      for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]] as const) {
        const shader = gl.createShader(type);
        if (!shader) return;
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        gl.attachShader(program, shader);
        gl.deleteShader(shader);
      }
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return;
      gl.useProgram(program);
      for (const [index, image] of images.entries()) {
        const texture = gl.createTexture();
        if (!texture) return;
        textures.push(texture);
        gl.activeTexture(gl.TEXTURE0 + index);
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
        gl.uniform1i(gl.getUniformLocation(program, index ? 'masks' : 'art'), index);
      }
      if (gl.getError() !== gl.NO_ERROR) return;
      const motion = gl.getUniformLocation(program, 'motion');
      let last = -Infinity;
      const draw = (now: number) => {
        frame = requestAnimationFrame(draw);
        if (document.hidden || now - last < (subtle ? 80 : 40)) return;
        last = now;
        x += (targetX - x) * .13;
        y += (targetY - y) * .13;
        gl.uniform3f(motion, x, y, now * .001);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      };
      gl.viewport(0, 0, canvas.width, canvas.height);
      draw(performance.now());
      canvas.style.opacity = '1';
      window.addEventListener('pointermove', move, { passive: true });
      window.addEventListener('blur', reset);
    }
    void start().catch(stop);
    return () => {
      disposed = true;
      stop();
      window.removeEventListener('pointermove', move);
      window.removeEventListener('blur', reset);
      canvas.removeEventListener('webglcontextlost', stop);
      textures.forEach(texture => gl.deleteTexture(texture));
      gl.deleteProgram(program);
    };
  }, [src, subtle]);

  return (
    <>
      <canvas ref={ref} width={subtle ? 1200 : 1920} height={subtle ? 800 : 1280}
        className="theme-backdrop-media absolute inset-0 h-full w-full object-cover" style={style} />
      {Array.from({ length: subtle ? 6 : 16 }, (_, i) => (
        <span key={i} className="sunset-petal" style={{
          left: (i * 37 % 112) + '%', opacity: .46 + (i % 4) * .14,
          animationDuration: (12 + i % 8) + 's', animationDelay: -(i * 5.37 % 15) + 's',
        }} />
      ))}
    </>
  );
}
