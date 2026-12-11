import { Suspense, useLayoutEffect, useRef } from "react";
import { Skeleton } from "../components/ui/primitives";
import { Navigate, NavLink, Outlet } from "react-router";
import { useWorkspace } from "../layout/workspace";
import { useMe } from "../lib/hooks";
import { cx } from "../lib/util";
import { SettingsCard, SettingsSection } from "./Section";
import { GROUPS, groupLabel, visibleSections, type SettingsSectionDef } from "./sections";

/** One settings area: the section nav (a tab strip on phones) beside the current section. */
export function SettingsLayout() {
  const me = useMe();
  const workspace = useWorkspace();
  const sections = visibleSections(me.data, workspace);
  const link = (s: SettingsSectionDef, className: string) => (
    <NavLink key={s.path} to={`/settings/${s.path}`} end className={({ isActive }) => cx(className, isActive && "active")}
      onPointerEnter={s.component.preload} onFocus={s.component.preload}>
      {s.icon} <span>{s.label}</span>
    </NavLink>
  );
  // The title (and the tab strip on phones) stays at the top while the section scrolls; the side nav pins below it.
  const pageRef = useRef<HTMLDivElement>(null);
  const headRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const page = pageRef.current, head = headRef.current;
    if (!page || !head) return;
    const ro = new ResizeObserver(() => page.style.setProperty("--settings-head-h", `${head.offsetHeight}px`));
    ro.observe(head);
    return () => ro.disconnect();
  }, []);
  return (
    <div className="page settings-scroll" ref={pageRef}>
      <div className="page-inner settings-page">
        <div className="settings-head" ref={headRef}>
          <h1 className="settings-title"><span className="gradient-text">Settings</span></h1>
          <nav className="tabs-list settings-tabs" aria-label="Settings sections">{sections.map((s) => link(s, "tabs-trigger"))}</nav>
        </div>
        <div className="settings-layout">
          <nav className="settings-nav" aria-label="Settings sections">
            {GROUPS.map((g) => {
              const items = sections.filter((s) => s.group === g);
              if (!items.length) return null;
              return (
                <div key={g} className="settings-nav-group">
                  <div className="tag truncate">{groupLabel(g, workspace)}</div>
                  {items.map((s) => link(s, "nav-link"))}
                </div>
              );
            })}
          </nav>
          <div className="settings-body"><Outlet /></div>
        </div>
      </div>
    </div>
  );
}

/** A section's route: anything the user may not see sends them to their profile. */
export function SectionGate({ section }: { section: SettingsSectionDef }) {
  const me = useMe();
  const workspace = useWorkspace();
  if (!me.data) return null;
  if (!section.visible(me.data, workspace)) return <Navigate to="/settings/profile" replace />;
  const Section = section.component;
  // While the section's chunk loads, its title is already in place.
  const loading = <SettingsSection title={section.label}><SettingsCard><Skeleton rows={3} /></SettingsCard></SettingsSection>;
  return <Suspense fallback={loading}><Section /></Suspense>;
}
