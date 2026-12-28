import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Hand, MessageCircle, Pause, Play, Square, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { useAnimatedThemes } from '@/modules/animated-themes/context/useAnimatedThemes';
import type { mountAris } from '@/modules/animated-themes/utils/arisScene';

/** AnimatedThemeBackdrop moves one live scene between the wallpaper and a modal gesture surface. */
export function ArisLayer({ paused, onFallback }: { paused: boolean; onFallback: (fallback: boolean) => void }) {
  const { t } = useTranslation('settings', { keyPrefix: 'appearanceSettings.animatedThemes' });
  const actionsHost = useAnimatedThemes()?.actionsSlot?.element;
  const host = useRef<HTMLDivElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const scene = useRef<Awaited<ReturnType<typeof mountAris>>>(undefined);
  // Only an explicit user gesture may animate a scene under reduced motion.
  const [open, setOpen] = useState(false);
  // Keep the poster visible while downloading the skeleton or recovering from context loss.
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  // Voice decoding can fail independently of an otherwise working animation.
  const [voiceError, setVoiceError] = useState(false);
  // The user can override automatic data-saving or motion preferences for this session.
  const [playAnyway, setPlayAnyway] = useState(false);
  const enabled = open || !paused || playAnyway;
  useEffect(() => {
    if (!enabled || !host.current) return;
    const controller = new AbortController();
    const canvas = document.createElement('canvas');
    canvas.className = 'absolute inset-0 h-full w-full touch-none';
    canvas.style.visibility = 'hidden';
    host.current.append(canvas);
    function fail() {
      if (controller.signal.aborted) return;
      controller.abort();
      canvas.remove();
      scene.current = undefined;
      setStatus('error');
      onFallback(true);
    }
    canvas.addEventListener('voiceerror', () => setVoiceError(true), { signal: controller.signal });
    if (!window.WebGLRenderingContext) {
      fail();
      return () => onFallback(false);
    }
    void import('@/modules/animated-themes/utils/arisScene').then(async ({ mountAris }) => {
      if (controller.signal.aborted) return;
      const player = await mountAris(canvas, controller.signal, fail);
      if (!player || controller.signal.aborted) return;
      scene.current = player;
      setStatus('ready');
      canvas.style.visibility = 'visible';
      onFallback(false);
    }).catch(fail);
    return () => {
      controller.abort();
      canvas.remove();
      scene.current = undefined;
      onFallback(false);
      setStatus('loading');
    };
  }, [enabled, onFallback]);

  useEffect(() => {
    if (status !== 'ready') return;
    const canvas = host.current?.querySelector('canvas') ?? surface.current?.querySelector('canvas');
    if (canvas) (open ? surface : host).current?.append(canvas);
    scene.current?.focus(open);
  }, [open, status]);

  return (
    <>
      <div ref={host} className="absolute inset-0" />
      {createPortal(
        <div className="aris-actions">
          {paused && <button type="button" className="aris-launch" aria-pressed={playAnyway}
            aria-label={t(playAnyway ? 'arisPause' : 'arisPlay')} onClick={() => setPlayAnyway(value => !value)}>
            {playAnyway ? <Pause size={16} /> : <Play size={16} />}
            <span>{t(playAnyway ? 'arisPause' : 'arisPlay')}</span>
          </button>}
          <button type="button" className="aris-launch" aria-label={t('arisInteract')} aria-haspopup="dialog" onClick={() => {
            dialog.current?.showModal();
            setOpen(true);
          }}>
            <Hand size={16} /><span>{t('arisInteract')}</span>
          </button>
        </div>,
        actionsHost ?? document.body,
      )}
      {createPortal(
        <dialog ref={dialog} className="aris-dialog" aria-label={t('arisInteract')} onClose={() => {
          scene.current?.focus(false);
          setOpen(false);
        }}>
          <div ref={surface} className="absolute inset-0" />
          <button type="button" className="aris-close" aria-label={t('arisClose')} onClick={() => dialog.current?.close()}><X size={20} /></button>
          <div className="aris-controls">
            <p role="status">{t(status === 'error' ? 'arisError' : status === 'loading' ? 'arisLoading' : voiceError ? 'arisVoiceError' : 'arisHint')}</p>
            {status === 'ready' && <div className="flex justify-center gap-2">
              <button type="button" onClick={() => {
                const player = scene.current;
                player?.pat();
                window.setTimeout(() => player?.release(), 1100);
              }}><Hand size={17} />{t('arisPat')}</button>
              <button type="button" onClick={() => { setVoiceError(false); scene.current?.talk(); }}><MessageCircle size={17} />{t('arisTalk')}</button>
              <button type="button" aria-label={t('arisStop')} onClick={() => scene.current?.reset()}><Square size={15} /></button>
            </div>}
          </div>
        </dialog>,
        document.body,
      )}
    </>
  );
}
