export type GraphicType = 'lower-third' | 'callout' | 'highlight';

export type GraphicPosition =
  | 'bottom-left'
  | 'bottom-right'
  | 'top-left'
  | 'top-right'
  | 'center'
  | 'custom';

export type GraphicMeta = {
  width: number;
  height: number;
  fps: number;
  durationInFrames: number;
};

export type LowerThirdProps = {
  title: string;
  subtitle?: string;
  accentColor?: string;
  backgroundColor?: string;
  textColor?: string;
  animation?: 'slide' | 'fade' | 'none';
  _meta?: GraphicMeta;
};

export type CalloutProps = {
  title: string;
  body?: string;
  badge?: string;
  accentColor?: string;
  backgroundColor?: string;
  textColor?: string;
  animation?: 'pop' | 'slide' | 'fade' | 'none';
  _meta?: GraphicMeta;
};

export type HighlightProps = {
  label?: string;
  color?: string;
  backgroundColor?: string;
  strokeWidth?: number;
  borderRadius?: number;
  animation?: 'pulse' | 'draw' | 'fade' | 'none';
  _meta?: GraphicMeta;
};

export type GraphicItem = {
  id: string;
  type: GraphicType;
  timelineIn: number;
  timelineOut: number;
  width: number;
  height: number;
  position: GraphicPosition;
  x?: number;
  y?: number;
  marginPx?: number;
  zIndex?: number;
  props: LowerThirdProps | CalloutProps | HighlightProps;
};
