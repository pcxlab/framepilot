import React from 'react';
import { AbsoluteFill, interpolate, spring, useCurrentFrame, useVideoConfig } from 'remotion';
import type { CalloutProps } from '../types';

export const Callout: React.FC<CalloutProps> = ({
  title,
  body = '',
  badge = 'NOTE',
  accentColor = '#a9ec66',
  backgroundColor = 'rgba(20, 23, 27, 0.94)',
  textColor = '#f4f6f8',
  animation = 'pop'
}) => {
  const frame = useCurrentFrame();
  const { fps, durationInFrames } = useVideoConfig();

  const exitFrames = Math.min(Math.round(fps * 0.25), Math.max(1, Math.floor(durationInFrames / 4)));
  const exitStart = Math.max(0, durationInFrames - exitFrames);

  const enter =
    animation === 'none'
      ? 1
      : spring({
          frame,
          fps,
          config: { damping: 16, stiffness: 180, mass: 0.65 }
        });

  const exit =
    animation === 'none'
      ? 0
      : interpolate(frame, [exitStart, durationInFrames], [0, 1], {
          extrapolateLeft: 'clamp',
          extrapolateRight: 'clamp'
        });

  const visibility = Math.max(0, Math.min(1, enter * (1 - exit)));
  const scale = animation === 'pop' ? interpolate(visibility, [0, 1], [0.88, 1]) : 1;
  const translateY = animation === 'slide' ? interpolate(1 - visibility, [0, 1], [24, 0]) : 0;

  return (
    <AbsoluteFill
      style={{
        backgroundColor: 'transparent',
        justifyContent: 'center',
        alignItems: 'center',
        padding: 12,
        boxSizing: 'border-box',
        fontFamily: 'Segoe UI, Inter, system-ui, -apple-system, sans-serif'
      }}
    >
      <div
        style={{
          width: '100%',
          height: '100%',
          opacity: visibility,
          transform: `translateY(${translateY}px) scale(${scale})`,
          transformOrigin: 'center center',
          borderRadius: 12,
          backgroundColor,
          border: `2px solid ${accentColor}`,
          boxShadow: '0 10px 28px rgba(0, 0, 0, 0.4)',
          padding: '12px 18px',
          boxSizing: 'border-box',
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'center',
          gap: 5
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          {badge ? (
            <span
              style={{
                backgroundColor: accentColor,
                color: '#111417',
                fontSize: 12,
                fontWeight: 800,
                letterSpacing: '0.08em',
                padding: '3px 8px',
                borderRadius: 4,
                flexShrink: 0
              }}
            >
              {badge}
            </span>
          ) : null}
          <span
            style={{
              color: textColor,
              fontSize: 22,
              fontWeight: 700,
              lineHeight: 1.15,
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis'
            }}
          >
            {title}
          </span>
        </div>
        {body ? (
          <div
            style={{
              color: '#cdd4dc',
              fontSize: 16,
              lineHeight: 1.3,
              overflow: 'hidden'
            }}
          >
            {body}
          </div>
        ) : null}
      </div>
    </AbsoluteFill>
  );
};
