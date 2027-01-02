import type { ReactNode } from 'react';

export interface PageHeaderProps {
  /** Optional uppercase context label displayed above the title. */
  eyebrow?: ReactNode;
  /** Primary page heading text or custom inline-heading slot (when titleAs="custom"). */
  title: ReactNode;
  /**
   * Controls whether `title` is wrapped in an `<h1>` element (default)
   * or rendered directly for views with inline-editable heading controls.
   */
  titleAs?: 'h1' | 'custom';
  /** Optional compact description/subtitle below the title. */
  description?: ReactNode;
  /** Optional metrics strip or supplementary metadata shown alongside the header. */
  metrics?: ReactNode;
  /** Optional right-aligned page action controls. */
  actions?: ReactNode;
  /** Optional additional class name for view-specific spacing adjustments. */
  className?: string;
  /** Optional element id for landmark/heading associations. */
  id?: string;
  /** Optional accessible label for the header landmark. */
  ariaLabel?: string;
}

/**
 * Reusable presentational page header for FramePilot views.
 * Owns no navigation, API calls, project state, or business logic.
 */
export function PageHeader({
  eyebrow,
  title,
  titleAs = 'h1',
  description,
  metrics,
  actions,
  className,
  id,
  ariaLabel
}: PageHeaderProps) {
  const rootClassName = className ? `fp-page-header ${className}` : 'fp-page-header';
  const hasAside = Boolean(metrics || actions);

  return (
    <header className={rootClassName} id={id} aria-label={ariaLabel}>
      <div className="fp-page-header-main">
        {eyebrow && <span className="fp-page-header-eyebrow">{eyebrow}</span>}
        <div className="fp-page-header-title-row">
          {titleAs === 'custom' ? title : <h1 className="fp-page-header-title">{title}</h1>}
        </div>
        {description && <p className="fp-page-header-description">{description}</p>}
      </div>

      {hasAside && (
        <div className="fp-page-header-aside">
          {metrics && <div className="fp-page-header-metrics">{metrics}</div>}
          {actions && <div className="fp-page-header-actions">{actions}</div>}
        </div>
      )}
    </header>
  );
}
