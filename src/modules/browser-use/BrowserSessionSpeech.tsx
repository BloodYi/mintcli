import { useCallback, useEffect, useRef, useState } from 'react';
import { Square, Volume2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import emptyAudio from '@/modules/browser-use/assets/mandarin-empty.mp3';
import readyAudio from '@/modules/browser-use/assets/mandarin-ready.mp3';
import stoppedAudio from '@/modules/browser-use/assets/mandarin-stopped.mp3';
import stoppedNoScreenshotAudio from '@/modules/browser-use/assets/mandarin-stopped-no-screenshot.mp3';
import unavailableAudio from '@/modules/browser-use/assets/mandarin-unavailable.mp3';
import waitingAudio from '@/modules/browser-use/assets/mandarin-waiting.mp3';
import { Button } from '@/shared/ui';

type BrowserSessionSpeechProps = {
  status?: 'ready' | 'stopped' | 'unavailable';
  hasScreenshot: boolean;
  title?: string | null;
};

// Recordings use the eSpeak NG Mandarin voice so playback also works on devices without a Mandarin voice.
function getMandarinAnnouncement(status: BrowserSessionSpeechProps['status'], hasScreenshot: boolean) {
  if (status === 'ready') {
    return hasScreenshot
      ? { text: '当前浏览会话正在运行。截图已就绪。', audio: readyAudio }
      : { text: '当前浏览会话正在运行。正在等待截图。', audio: waitingAudio };
  }
  if (status === 'stopped') {
    return hasScreenshot
      ? { text: '当前浏览会话已停止。最后一张截图仍可查看。', audio: stoppedAudio }
      : { text: '当前浏览会话已停止。没有可查看的截图。', audio: stoppedNoScreenshotAudio };
  }
  if (status === 'unavailable') {
    return { text: '当前浏览会话暂不可用。', audio: unavailableAudio };
  }
  return { text: '当前没有浏览会话。智能体打开网页后，会在这里显示。', audio: emptyAudio };
}

/** Used by BrowserUsePanel to read the selected browser session's status and screenshot availability in Mandarin. */
export default function BrowserSessionSpeech({ status, hasScreenshot, title }: BrowserSessionSpeechProps) {
  const { t } = useTranslation('settings');
  const utteranceRef = useRef<SpeechSynthesisUtterance | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  // Show a stop action until the current utterance or recording finishes.
  const [playing, setPlaying] = useState(false);
  // Report a playback failure so the user can retry.
  const [failed, setFailed] = useState(false);

  const stopPlayback = useCallback(() => {
    if (utteranceRef.current) {
      utteranceRef.current = null;
      window.speechSynthesis.cancel();
    }
    const audio = audioRef.current;
    audioRef.current = null;
    audio?.pause();
  }, []);

  useEffect(() => stopPlayback, [stopPlayback]);

  const togglePlayback = () => {
    if (playing) {
      stopPlayback();
      setPlaying(false);
      return;
    }

    setFailed(false);
    setPlaying(true);
    const announcement = getMandarinAnnouncement(status, hasScreenshot);

    const playRecording = () => {
      const audio = new Audio(announcement.audio);
      audioRef.current = audio;
      const finish = (error = false) => {
        if (audioRef.current !== audio) return;
        audioRef.current = null;
        setPlaying(false);
        setFailed(error);
      };
      audio.onended = () => finish();
      audio.onerror = () => finish(true);
      void audio.play().catch(() => finish(true));
    };

    const synthesis = window.speechSynthesis;
    const voice = synthesis?.getVoices().find((entry) => /^(?:zh(?:-cn|-hans(?:-cn)?)?|cmn(?:-cn)?)$/i.test(entry.lang));
    if (!voice || typeof SpeechSynthesisUtterance === 'undefined') {
      playRecording();
      return;
    }

    const pageTitle = title?.trim().slice(0, 120);
    const utterance = new SpeechSynthesisUtterance(pageTitle ? `页面标题，${pageTitle}。${announcement.text}` : announcement.text);
    utterance.lang = 'zh-CN';
    utterance.voice = voice;
    utteranceRef.current = utterance;
    utterance.onend = () => {
      if (utteranceRef.current !== utterance) return;
      utteranceRef.current = null;
      setPlaying(false);
    };
    utterance.onerror = () => {
      if (utteranceRef.current !== utterance) return;
      utteranceRef.current = null;
      playRecording();
    };
    synthesis.speak(utterance);
  };

  const label = t(playing ? 'browserUse.stopMandarin' : 'browserUse.playMandarin');
  return (
    <div className="flex items-center gap-2">
      {failed && <span role="status" className="text-xs text-destructive">{t('browserUse.mandarinFailed')}</span>}
      <Button type="button" variant="outline" size="sm" onClick={togglePlayback} title={label} aria-label={label}>
        {playing ? <Square className="h-3.5 w-3.5" /> : <Volume2 className="h-3.5 w-3.5" />}
        <span className="hidden sm:inline">{label}</span>
      </Button>
    </div>
  );
}
