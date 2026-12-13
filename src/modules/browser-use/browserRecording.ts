export type BrowserRecordingResult = {
  blob: Blob;
  url: string;
  filename: string;
  durationSec: number;
  sizeBytes: number;
};

export type BrowserScreenRecorder = {
  updateFrame: (dataUrl: string | null) => void;
  stop: () => Promise<BrowserRecordingResult>;
  abort: () => void;
};

function pickSupportedMimeType(): string {
  if (typeof MediaRecorder === 'undefined') return 'video/webm';
  const candidates = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
  for (const mime of candidates) {
    if (typeof MediaRecorder.isTypeSupported === 'function' && MediaRecorder.isTypeSupported(mime)) {
      return mime;
    }
  }
  return 'video/webm';
}

/**
 * Records a browser-use screenshot stream onto an offscreen canvas using MediaRecorder,
 * producing a downloadable WebM video without requiring browser tab-capture permissions.
 */
export function startBrowserScreenRecording(options: {
  width: number;
  height: number;
  initialFrameUrl?: string | null;
}): BrowserScreenRecorder {
  if (typeof MediaRecorder === 'undefined') {
    throw new Error('当前浏览器不支持 MediaRecorder 录屏功能。');
  }
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(320, Math.min(1920, Math.round(options.width || 1280)));
  canvas.height = Math.max(240, Math.min(1440, Math.round(options.height || 800)));
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('无法初始化录屏画布。');
  }
  if (typeof canvas.captureStream !== 'function') {
    throw new Error('当前浏览器不支持 Canvas 录屏流。');
  }

  ctx.fillStyle = '#09090b';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  let latestImage: HTMLImageElement | null = null;
  let lastDataUrl: string | null = null;

  const drawLatest = () => {
    if (!latestImage || !latestImage.complete || latestImage.naturalWidth <= 0) return;
    ctx.fillStyle = '#09090b';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    const scale = Math.min(canvas.width / latestImage.naturalWidth, canvas.height / latestImage.naturalHeight);
    const drawW = latestImage.naturalWidth * scale;
    const drawH = latestImage.naturalHeight * scale;
    const dx = (canvas.width - drawW) / 2;
    const dy = (canvas.height - drawH) / 2;
    ctx.drawImage(latestImage, dx, dy, drawW, drawH);
  };

  const updateFrame = (dataUrl: string | null) => {
    if (!dataUrl || dataUrl === lastDataUrl) return;
    lastDataUrl = dataUrl;
    const img = new Image();
    img.onload = () => {
      latestImage = img;
      drawLatest();
    };
    img.src = dataUrl;
  };

  if (options.initialFrameUrl) {
    updateFrame(options.initialFrameUrl);
  }

  const stream = canvas.captureStream(8);
  const mimeType = pickSupportedMimeType();
  const recorder = new MediaRecorder(stream, { mimeType });
  const chunks: Blob[] = [];
  const startedAt = Date.now();

  recorder.ondataavailable = (event) => {
    if (event.data && event.data.size > 0) {
      chunks.push(event.data);
    }
  };

  const redrawTimer = window.setInterval(drawLatest, 250);
  recorder.start(500);

  const cleanup = () => {
    window.clearInterval(redrawTimer);
    stream.getTracks().forEach((track) => track.stop());
  };

  return {
    updateFrame,
    stop: () => new Promise<BrowserRecordingResult>((resolve, reject) => {
      recorder.onerror = () => {
        cleanup();
        reject(new Error('录屏过程中发生编码错误。'));
      };
      recorder.onstop = () => {
        cleanup();
        const blob = new Blob(chunks, { type: mimeType });
        const url = URL.createObjectURL(blob);
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        resolve({
          blob,
          url,
          filename: `browser-recording-${stamp}.webm`,
          durationSec: Math.max(1, Math.round((Date.now() - startedAt) / 1000)),
          sizeBytes: blob.size,
        });
      };
      if (recorder.state !== 'inactive') {
        recorder.stop();
      } else {
        cleanup();
        const blob = new Blob(chunks, { type: mimeType });
        resolve({
          blob,
          url: URL.createObjectURL(blob),
          filename: `browser-recording-${Date.now()}.webm`,
          durationSec: Math.max(1, Math.round((Date.now() - startedAt) / 1000)),
          sizeBytes: blob.size,
        });
      }
    }),
    abort: () => {
      cleanup();
      if (recorder.state !== 'inactive') {
        try {
          recorder.stop();
        } catch {
          // ignore
        }
      }
    },
  };
}
