import type { ReactNode } from "react";

/** One settings section: its title row (with any actions on the right), a description, then its cards. */
export function SettingsSection({ title, description, actions, children }: {
  title: ReactNode; description?: ReactNode; actions?: ReactNode; children: ReactNode;
}) {
  return (
    <section className="settings-section">
      <div className="settings-section-head">
        <div>
          <h2>{title}</h2>
          {description && <p className="muted">{description}</p>}
        </div>
        {actions && <div className="settings-actions">{actions}</div>}
      </div>
      {children}
    </section>
  );
}

/** A card inside a section. Actions always sit on the heading row. */
export function SettingsCard({ title, description, actions, children }: {
  title?: ReactNode; description?: ReactNode; actions?: ReactNode; children?: ReactNode;
}) {
  return (
    <div className="card settings-card">
      {(title || actions) && (
        <div className="settings-card-head">
          {title && <h3>{title}</h3>}
          {actions && <div className="settings-actions">{actions}</div>}
        </div>
      )}
      {description && <p className="muted settings-card-desc">{description}</p>}
      {children}
    </div>
  );
}
