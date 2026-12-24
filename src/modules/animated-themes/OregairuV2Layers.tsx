import { useEffect, useRef, useState } from 'react';
import { MaskedMotionLayer } from '@/modules/animated-themes/MaskedMotionLayer';
import rawLayers from '@/modules/animated-themes/oregairu-v2-mask-manifest.json';

type SpriteSpec = {
  sourceSize: number[];
  box: number[];
  sprite: string;
  phase: number;
  plate: string;
  occluder?: string;
  motionStrength: number;
  pivotY: number;
  tipY: number;
  swayBounds?: number[];
  motionPx?: number[];
  motionStyle?: string;
};

const LAYERS: Record<string, SpriteSpec[]> = rawLayers;

/** Used by AnimatedThemeBackdrop to select cropped image-only motion for the resolved V2 poster. */
export function OregairuV2Layers() {
  const marker=useRef<HTMLSpanElement>(null);
  const [file,setFile]=useState('');
  useEffect(()=>{
    const image=marker.current?.parentElement?.querySelector<HTMLImageElement>('img[data-theme-poster="true"]');
    if (!image) return;
    const sync=()=>{
      const src=image.currentSrc;
      const leaf=src?new URL(src).pathname.split('/').pop()??'':'';
      setFile(image.complete && image.naturalWidth && Object.prototype.hasOwnProperty.call(LAYERS,leaf)?leaf:'');
    };
    image.addEventListener('load',sync);
    image.addEventListener('error',sync);
    window.addEventListener('resize',sync);
    window.addEventListener('pageshow',sync);
    document.addEventListener('visibilitychange',sync);
    sync();
    return ()=>{
      image.removeEventListener('load',sync);
      image.removeEventListener('error',sync);
      window.removeEventListener('resize',sync);
      window.removeEventListener('pageshow',sync);
      document.removeEventListener('visibilitychange',sync);
    };
  },[]);
  return <>
    <span ref={marker} hidden />
    {LAYERS[file]?.filter(layer=>layer.sourceSize.length===2 && layer.box.length===4).map(layer=><MaskedMotionLayer
      key={layer.sprite}
      posterFile={file}
      sourceSize={[layer.sourceSize[0],layer.sourceSize[1]]}
      box={[layer.box[0],layer.box[1],layer.box[2],layer.box[3]]}
      sprite={`${import.meta.env.BASE_URL}themes/${layer.sprite}`}
      plate={`${import.meta.env.BASE_URL}themes/${layer.plate}`}
      occluder={layer.occluder ? `${import.meta.env.BASE_URL}themes/${layer.occluder}` : undefined}
      phase={layer.phase}
      motionPx={layer.motionPx && layer.motionPx.length === 2 ? [layer.motionPx[0], layer.motionPx[1]] : undefined}
      motionStyle={layer.motionStyle === 'lock' ? 'lock' : 'flag'}
      motionStrength={layer.motionStrength}
      pivotY={layer.pivotY}
      tipY={layer.tipY}
      swayBounds={layer.swayBounds && layer.swayBounds.length === 2 ? [layer.swayBounds[0], layer.swayBounds[1]] : undefined}
    />)}
  </>;
}
