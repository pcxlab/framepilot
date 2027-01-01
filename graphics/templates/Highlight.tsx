import React from 'react';
import { AbsoluteFill, interpolate, useCurrentFrame, useVideoConfig } from 'remotion';
import type { HighlightProps } from '../types';

export const Highlight: React.FC<HighlightProps> = ({
  label = '',
  color = '#a9ec66',
  backgroundColor = 'rgba(169, 236, 102, 0.14)',
  strokeWidth = 5,
  borderRadius = 12,
  animation = 'pulse'
}) => {
  const frame = useCurrentFrame();
  const { fps, durationInFrames } = useVideoConfig();

  const fadeFrames = Math.min(Math.round(fps * 0.2), Math.max(1, Math.floor(durationInFrames / 4)));
  const fadeOutStart = Math.max(0, durationInFrames - fadeFrames);

  const opacity =
    animation === 'none'
      ? 1
      : Math.min(
          interpolate(frame, [0, fadeFrames], [0, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' }),
          interpolate(frame, [fadeOutStart, durationInFrames], [1, 0], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' })
        );

  const pulseScale =
    animation === 'pulse'
      ? 1 + 0.015 * Math.sin((frame / Math.max(1, fps)) * Math.PI * 3)
      : 1;

  const drawProgress =
    animation === 'draw'
      ? interpolate(frame, [0, Math.max(1, Math.round(fps * 0.35))], [0.85, 1], {
          extrapolateLeft: 'clamp',
          extrapolateRight: 'clamp'
        })
      : 1;

  return (
    <AbsoluteFill
      style={{
        backgroundColor: 'transparent',
        padding: label ? '30px 10px 10px 10px' : 10,
        boxSizing: 'border-box',
        fontFamily: 'Segoe UI, Inter, system-ui, -apple-system, sans-serif'
      }}
    >
      <div
        style={{
          position: 'relative',
          width: '100%',
          height: '100%',
          opacity,
          transform: `scale(${pulseScale * drawProgress})`,
          transformOrigin: 'center center',
          border: `${strokeWidth}px solid ${color}`,
          borderRadius,
          backgroundColor,
          boxSizing: 'border-box'
        }}
      >
        {label ? (
          <div
            style={{
              position: 'absolute',
              top: -26,
              left: 0,
              backgroundColor: color,
              color: '#111417',
              fontSize: 13,
              fontWeight: 800,
              letterSpacing: '0.06em',
              padding: '3px 10px',
              borderRadius: '6px 6px 6px 0',
              whiteSpace: 'nowrap'
            }}
          >
            {label}
          </div>
        ) : null}
      </div>
    </AbsoluteFill>
  );
};
