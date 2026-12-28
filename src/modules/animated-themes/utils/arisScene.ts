import {
  AnimationState, AnimationStateData, GLTexture, TextureAtlas, AtlasAttachmentLoader, ManagedWebGLRenderingContext,
  Physics, SceneRenderer, Skeleton, SkeletonBinary,
} from '@esotericsoftware/spine-webgl';

// Workshop 3650874083 uses a 3200 × 2000 stage centred on (0, 900).
const BASE = import.meta.env.BASE_URL + 'themes/aris/';
const MODEL = 'CH0334_home';

export async function mountAris(canvas: HTMLCanvasElement, signal: AbortSignal, fail: () => void) {
  const gl = canvas.getContext('webgl', { alpha: false, antialias: false, powerPreference: 'low-power' });
  if (!gl) throw new Error('WebGL unavailable');
  const context = new ManagedWebGLRenderingContext(gl);
  let atlas: TextureAtlas | undefined;
  const renderer = new SceneRenderer(canvas, context, true);
  let frame = 0;
  let audio: AudioContext | undefined;
  let source: AudioBufferSourceNode | undefined;
  let revision = 0;
  const clips = new Map<string, Promise<AudioBuffer>>();
  function stopVoice() {
    revision++;
    source?.stop();
    source = undefined;
  }
  signal.addEventListener('abort', () => {
    cancelAnimationFrame(frame);
    stopVoice();
    void audio?.close();
    renderer.dispose();
    atlas?.dispose();
    context.dispose();
  }, { once: true });
  canvas.addEventListener('webglcontextlost', fail, { signal });
  // Own each atlas texture once. The generic cache also disposes the individual pages.
  const [text, bytes] = await Promise.all([
    fetch(BASE + MODEL + '.atlas', { signal }).then(response => response.text()),
    fetch(BASE + MODEL + '.skel', { signal }).then(response => response.arrayBuffer()),
  ]);
  if (signal.aborted) return;
  atlas = new TextureAtlas(text);
  await Promise.all(atlas.pages.map(async page => {
    const image = new Image();
    image.src = BASE + page.name;
    await image.decode();
    if (!signal.aborted) page.setTexture(new GLTexture(context, image, true));
  }));
  if (signal.aborted) return;
  const reader = new SkeletonBinary(new AtlasAttachmentLoader(atlas));
  const skeleton = new Skeleton(reader.readSkeletonData(new Uint8Array(bytes)));
  const state = new AnimationState(new AnimationStateData(skeleton.data));
  state.data.defaultMix = .22;
  state.setAnimation(0, 'Idle_01', true);
  const head = skeleton.findBone('Touch_Point')!;
  const eyes = skeleton.findBone('Touch_Eye')!;
  let number = 0;
  let patting = false;
  let dragX = 0, dragY = 0, gazeX = 0, gazeY = 0;
  let interactive = false;
  let idleTime = 0;
  function reset() {
    stopVoice();
    idleTime = 0;
    patting = false;
    dragX = dragY = gazeX = gazeY = 0;
    state.setEmptyAnimation(1, .2);
    state.setEmptyAnimation(2, .2);
  }
  function talk() {
    reset();
    number = number % 5 + 1;
    // Unlock audio during the gesture, before Spine fires its first delayed cue.
    const current = revision;
    if (!window.AudioContext) {
      failAudio();
      return;
    }
    const ctx = audio ??= new AudioContext();
    void ctx.resume().catch(failAudio);
    function failAudio() {
      if (current === revision) canvas.dispatchEvent(new Event('voiceerror'));
    }
    const ids = number <= 3 ? [number + '_1', number + '_2'] : [String(number)];
    for (const id of ids) {
      if (clips.has(id)) continue;
      const clip = fetch(BASE + 'CH0334_memoriallobby_' + id + '.mp3', { signal })
        .then(response => response.arrayBuffer()).then(bytes => ctx.decodeAudioData(bytes));
      clips.set(id, clip);
      void clip.catch(() => { clips.delete(id); failAudio(); });
    }
    const motion = state.setAnimation(1, 'Talk_0' + number + '_M', false);
    const face = state.setAnimation(2, 'Talk_0' + number + '_A', false);
    motion.listener = {
      event: (_, event) => {
        if (event.data.name !== 'Talk') return;
        const id = event.stringValue?.split('MemorialLobby_')[1];
        if (!id) return;
        void clips.get(id)?.then(buffer => {
          if (current !== revision || signal.aborted) return;
          source?.stop();
          source = ctx.createBufferSource();
          source.buffer = buffer;
          const gain = ctx.createGain();
          gain.gain.value = .65;
          source.connect(gain).connect(ctx.destination);
          source.start();
        }).catch(failAudio);
      },
    };
    state.addEmptyAnimation(1, .35, motion.animationEnd);
    state.addEmptyAnimation(2, .35, face.animationEnd);
  }
  function pat() {
    reset();
    patting = true;
    state.setAnimation(1, 'Pat_01_M', false);
  }
  function release() {
    if (!patting) return;
    patting = false;
    dragX = dragY = 0;
    state.setAnimation(1, 'PatEnd_01_M', false);
    state.addEmptyAnimation(1, .3, 1);
  }
  let scale = 1;
  let last = 0;
  const draw = (now: number) => {
    if (signal.aborted) return;
    frame = requestAnimationFrame(draw);
    if (document.hidden || now - last < (interactive ? 31 : 40)) return;
    const dt = Math.min(.1, (now - last) / 1000);
    last = now;
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    const ratio = Math.min(devicePixelRatio, 1920 / Math.max(w, h), 1.6);
    const width = Math.round(w * ratio), height = Math.round(h * ratio);
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
      gl.viewport(0, 0, width, height);
    }
    scale = Math.max(w / 3200, h / 2000);
    renderer.camera.viewportWidth = w / scale;
    renderer.camera.viewportHeight = h / scale;
    renderer.camera.position.set(0, 900 + (2000 - h / scale) * .26, 0);
    if (!interactive && (idleTime += dt) >= 46) {
      idleTime = 0;
      const variation = state.setAnimation(1, 'Idle_01_R', false);
      state.addEmptyAnimation(1, .3, variation.animationEnd);
    }
    state.update(dt);
    state.apply(skeleton);
    const hx = head.x, hy = head.y, ex = eyes.x, ey = eyes.y;
    head.x += dragX;
    head.y += dragY;
    eyes.x += gazeX;
    eyes.y += gazeY;
    skeleton.updateWorldTransform(Physics.update);
    head.x = hx; head.y = hy; eyes.x = ex; eyes.y = ey;
    gl.clear(gl.COLOR_BUFFER_BIT);
    renderer.begin();
    renderer.drawSkeleton(skeleton, false);
    renderer.end();
  };
  let pointer: number | undefined;
  let startX = 0, startY = 0;
  canvas.addEventListener('pointerdown', e => {
    if (!interactive || pointer !== undefined || e.button !== 0) return;
    pointer = e.pointerId;
    canvas.setPointerCapture(pointer);
    startX = e.offsetX;
    startY = e.offsetY;
    const x = (startX - canvas.clientWidth / 2) / scale;
    const y = startY / scale + (2000 - canvas.clientHeight / scale) * .24;
    if (Math.abs(x) < 360 && y > 235 && y < 690) pat();
  }, { signal });
  canvas.addEventListener('pointermove', e => {
    gazeX = (e.offsetX / canvas.clientWidth - .5) * 70;
    gazeY = (.5 - e.offsetY / canvas.clientHeight) * 40;
    if (!patting || pointer !== e.pointerId) return;
    const dx = (e.offsetX - startX) / scale, dy = (startY - e.offsetY) / scale;
    const factor = Math.min(.35, 30 / Math.max(1, Math.hypot(dx, dy)));
    dragX = dx * factor;
    dragY = dy * factor;
  }, { signal });
  canvas.addEventListener('pointerup', e => {
    if (pointer !== e.pointerId) return;
    pointer = undefined;
    if (patting) release();
    else if (Math.hypot(e.offsetX - startX, e.offsetY - startY) < 16) talk();
  }, { signal });
  canvas.addEventListener('lostpointercapture', () => { pointer = undefined; release(); }, { signal });
  document.addEventListener('visibilitychange', () => { if (document.hidden) reset(); }, { signal });
  draw(performance.now());
  return {
    talk, pat, release, reset,
    focus(open: boolean) {
      interactive = open;
      pointer = undefined;
      reset();
    },
  };
}
