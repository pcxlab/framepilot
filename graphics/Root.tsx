import React from 'react';
import { Composition } from 'remotion';
import type { CalculateMetadataFunction } from 'remotion';
import { LowerThird } from './templates/LowerThird';
import { Callout } from './templates/Callout';
import { Highlight } from './templates/Highlight';
import type { CalloutProps, GraphicMeta, HighlightProps, LowerThirdProps } from './types';

function resolveMeta(meta: GraphicMeta | undefined, defaults: GraphicMeta): GraphicMeta {
  const width = meta?.width && Number.isFinite(meta.width) ? Math.max(32, Math.round(meta.width)) : defaults.width;
  const height = meta?.height && Number.isFinite(meta.height) ? Math.max(32, Math.round(meta.height)) : defaults.height;
  const fps = meta?.fps && Number.isFinite(meta.fps) ? Math.max(1, Math.round(meta.fps)) : defaults.fps;
  const durationInFrames =
    meta?.durationInFrames && Number.isFinite(meta.durationInFrames)
      ? Math.max(1, Math.round(meta.durationInFrames))
      : defaults.durationInFrames;
  return { width, height, fps, durationInFrames };
}

const calcLowerThird: CalculateMetadataFunction<LowerThirdProps> = ({ props }) =>
  resolveMeta(props._meta, { width: 720, height: 120, fps: 30, durationInFrames: 90 });

const calcCallout: CalculateMetadataFunction<CalloutProps> = ({ props }) =>
  resolveMeta(props._meta, { width: 520, height: 120, fps: 30, durationInFrames: 90 });

const calcHighlight: CalculateMetadataFunction<HighlightProps> = ({ props }) =>
  resolveMeta(props._meta, { width: 420, height: 220, fps: 30, durationInFrames: 90 });

export const RemotionRoot: React.FC = () => {
  return (
    <>
      <Composition
        id="lower-third"
        component={LowerThird}
        durationInFrames={90}
        fps={30}
        width={720}
        height={120}
        defaultProps={{
          title: 'Speaker Name',
          subtitle: 'Role or topic',
          accentColor: '#a9ec66',
          backgroundColor: 'rgba(18, 20, 23, 0.92)',
          textColor: '#f4f6f8',
          animation: 'slide'
        }}
        calculateMetadata={calcLowerThird}
      />
      <Composition
        id="callout"
        component={Callout}
        durationInFrames={90}
        fps={30}
        width={520}
        height={120}
        defaultProps={{
          title: 'Key Point',
          body: 'Concise supporting note.',
          badge: 'NOTE',
          accentColor: '#a9ec66',
          backgroundColor: 'rgba(20, 23, 27, 0.94)',
          textColor: '#f4f6f8',
          animation: 'pop'
        }}
        calculateMetadata={calcCallout}
      />
      <Composition
        id="highlight"
        component={Highlight}
        durationInFrames={90}
        fps={30}
        width={420}
        height={220}
        defaultProps={{
          label: 'FOCUS AREA',
          color: '#a9ec66',
          backgroundColor: 'rgba(169, 236, 102, 0.14)',
          strokeWidth: 5,
          borderRadius: 12,
          animation: 'pulse'
        }}
        calculateMetadata={calcHighlight}
      />
    </>
  );
};
