import React from 'react';
import { AbsoluteFill, interpolate, spring, useCurrentFrame, useVideoConfig } from 'remotion';
import type { LowerThirdProps } from '../types';

export const LowerThird: React.FC<LowerThirdProps> = ({
  title,
  subtitle = '',
  accentColor = '#a9ec66',
  backgroundColor = 'rgba(18, 20, 23, 0.92)',
  textColor = '#f4f6f8',
  animation = 'slide'
}) => {
  const frame = useCurrentFrame();
  const { fps, durationInFrames } = useVideoConfig();

  const exitFrames = Math.min(Math.round(fps * 0.3), Math.max(1, Math.floor(durationInFrames / 4)));
  const exitStart = Math.max(0, durationInFrames - exitFrames);

  const enterSpring =
    animation === 'none'
      ? 1
      : spring({
          frame,
          fps,
          config: { damping: 18, stiffness: 160, mass: 0.7 }
        });

  const exitProgress =
    animation === 'none'
      ? 0
      : interpolate(frame, [exitStart, durationInFrames], [0, 1], {
          extrapolateLeft: 'clamp',
          extrapolateRight: 'clamp'
        });

  const visibility = Math.max(0, Math.min(1, enterSpring * (1 - exitProgress)));
  const translateX =
    animation === 'slide'
      ? interpolate(1 - visibility, [0, 1], [0, -36])
      : 0;
  const barScaleY =
    animation === 'none' ? 1 : Math.max(0, Math.min(1, visibility));

  return (
    <AbsoluteFill
      style={{
        backgroundColor: 'transparent',
        justifyContent: 'center',
        alignItems: 'flex-start',
        padding: 10,
        boxSizing: 'border-box',
        fontFamily: 'Segoe UI, Inter, system-ui, -apple-system, sans-serif'
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'stretch',
          width: '100%',
          height: '100%',
          opacity: visibility,
          transform: `translateX(${translateX}px)`,
          borderRadius: 10,
          overflow: 'hidden',
          backgroundColor,
          boxShadow: '0 8px 24px rgba(0, 0, 0, 0.38)'
        }}
      >
        <div
          style={{
            width: 8,
            flexShrink: 0,
            backgroundColor: accentColor,
            transformOrigin: 'top center',
            transform: `scaleY(${barScaleY})`
          }}
        />
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'center',
            padding: '10px 20px',
            minWidth: 0,
            flex: 1,
            gap: 4
          }}
        >
          <div
            style={{
              color: textColor,
              fontSize: 28,
              fontWeight: 700,
              lineHeight: 1.15,
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis'
            }}
          >
            {title}
          </div>
          {subtitle ? (
            <div
              style={{
                color: accentColor,
                fontSize: 17,
                fontWeight: 500,
                lineHeight: 1.2,
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis'
              }}
            >
              {subtitle}
            </div>
          ) : null}
        </div>
      </div>
    </AbsoluteFill>
  );
};
