import React from "react";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger" | "link";
export type ButtonSize = "sm" | "md";
export type BadgeTone = "neutral" | "success" | "warning" | "danger" | "info";

export function PageHeader({
  title,
  subtitle,
  actions,
}: {
  title: string;
  subtitle?: React.ReactNode;
  actions?: React.ReactNode;
}) {
  return (
    <div className="ds-page-header">
      <div className="ds-page-header__lead">
        <h1 className="ds-page-header__title">{title}</h1>
        {subtitle && <span className="ds-page-header__subtitle">{subtitle}</span>}
      </div>
      {actions && <div className="ds-page-header__actions">{actions}</div>}
    </div>
  );
}

export function Panel({
  title,
  meta,
  actions,
  flush,
  footer,
  className,
  children,
}: {
  title?: React.ReactNode;
  meta?: React.ReactNode;
  actions?: React.ReactNode;
  flush?: boolean;
  footer?: React.ReactNode;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <section className={className ? `ds-panel ${className}` : "ds-panel"}>
      {(title || meta || actions) && (
        <header className="ds-panel__head">
          <div className="ds-panel__head-lead">
            {title && <h2 className="ds-panel__title">{title}</h2>}
            {meta && <span className="ds-panel__meta">{meta}</span>}
          </div>
          {actions && <div className="ds-inline-actions">{actions}</div>}
        </header>
      )}
      <div className={flush ? "ds-panel__body ds-panel__body--flush" : "ds-panel__body"}>
        {children}
      </div>
      {footer && <footer className="ds-panel__foot">{footer}</footer>}
    </section>
  );
}

export function Button({
  variant = "secondary",
  size = "md",
  className,
  type = "button",
  ...rest
}: React.ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: ButtonVariant;
  size?: ButtonSize;
}) {
  const classes = [
    "ds-btn",
    variant !== "secondary" ? `ds-btn--${variant}` : "",
    size === "sm" ? "ds-btn--sm" : "",
    className || "",
  ]
    .filter(Boolean)
    .join(" ");
  return <button type={type} className={classes} {...rest} />;
}

export function LinkAction({
  variant = "link",
  size = "md",
  className,
  ...rest
}: React.AnchorHTMLAttributes<HTMLAnchorElement> & {
  variant?: ButtonVariant;
  size?: ButtonSize;
}) {
  const classes = [
    "ds-btn",
    variant !== "secondary" ? `ds-btn--${variant}` : "",
    size === "sm" ? "ds-btn--sm" : "",
    className || "",
  ]
    .filter(Boolean)
    .join(" ");
  return <a className={classes} {...rest} />;
}

export function Badge({
  tone = "neutral",
  dot = false,
  children,
}: {
  tone?: BadgeTone;
  dot?: boolean;
  children: React.ReactNode;
}) {
  const cls = tone === "neutral" ? "ds-badge" : `ds-badge ds-badge--${tone}`;
  return (
    <span className={cls}>
      {dot && <span className="ds-badge__dot" aria-hidden="true" />}
      {children}
    </span>
  );
}

export function Segmented<T extends string>({
  label,
  value,
  options,
  disabled,
  onChange,
}: {
  label: string;
  value: T;
  options: readonly { value: T; label: string }[];
  disabled?: boolean;
  onChange: (value: T) => void;
}) {
  return (
    <div className="ds-segmented" role="group" aria-label={label}>
      {options.map((opt) => (
        <button
          key={opt.value}
          type="button"
          className="ds-segmented__btn"
          aria-pressed={opt.value === value}
          disabled={disabled}
          onClick={() => onChange(opt.value)}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}

export function KeyValueRow({
  title,
  hint,
  children,
}: {
  title: React.ReactNode;
  hint?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="ds-kv-row">
      <div className="ds-kv-row__label">
        <span className="ds-kv-row__title">{title}</span>
        {hint && <span className="ds-kv-row__hint">{hint}</span>}
      </div>
      <div className="ds-inline-actions">{children}</div>
    </div>
  );
}

export function EmptyState({ text }: { text: string }) {
  return (
    <p className="ds-empty" role="status">
      {text}
    </p>
  );
}
