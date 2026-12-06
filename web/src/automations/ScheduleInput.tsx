/** The `schedule` setting of a scheduled trigger: repeat every so often, or run at a time on chosen days. */
import { useEffect } from "react";
import { Segmented, Select } from "../components/ui/primitives";
import { cx, timeZone } from "../lib/util";
import { defaultSchedule, intervalMinutes, WEEKDAYS, type Schedule } from "./schedule";

const MODES = [{ value: "daily", label: "At a time" }, { value: "interval", label: "Repeatedly" }] as const;

export function ScheduleInput({ value, onChange, minMinutes = 5 }: { value: Schedule | undefined; onChange: (v: Schedule) => void; minMinutes?: number }) {
  const here = timeZone() ?? "UTC";
  // A new trigger starts with a schedule (and the editor's timezone), so it never saves without one.
  useEffect(() => { if (!value) onChange(defaultSchedule(here)); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const s = value ?? defaultSchedule(here);
  const setMode = (m: Schedule["mode"]) => onChange(m === "interval" ? { mode: "interval", every: 1, unit: "hours" } : defaultSchedule(here));
  return (
    <div className="stack" style={{ gap: 8 }}>
      <Segmented value={s.mode} onChange={setMode} options={MODES} label="How it repeats" />
      {s.mode === "interval" ? (
        <>
          <div className="row">
            <span>Every</span>
            <input className="input" type="number" min={1} style={{ width: 80 }} value={s.every} aria-label="How many"
              onChange={(e) => onChange({ ...s, every: Math.max(1, Math.trunc(Number(e.target.value)) || 1) })} />
            <Select value={s.unit} onChange={(u) => onChange({ ...s, unit: u as "minutes" | "hours" })} style={{ width: 120 }} ariaLabel="Unit"
              options={[{ value: "minutes", label: "minutes" }, { value: "hours", label: "hours" }]} />
          </div>
          {intervalMinutes(s) < minMinutes
            ? <span className="error-text">A schedule runs at most every {minMinutes} minutes.</span>
            : <span className="hint">On the clock: every 15 minutes is :00, :15, :30 and :45.</span>}
        </>
      ) : (
        <>
          <div className="row">
            <span>At</span>
            <input className="input" type="time" style={{ width: 130 }} value={s.time} aria-label="Time"
              onChange={(e) => e.target.value && onChange({ ...s, time: e.target.value.slice(0, 5) })} />
          </div>
          <div className="segmented weekdays" role="group" aria-label="Days">
            {WEEKDAYS.map((d, i) => {
              const on = s.days.includes(i);
              return (
                <button key={d} type="button" className={cx("segment", on && "active")} aria-pressed={on}
                  onClick={() => onChange({ ...s, days: on ? s.days.filter((x) => x !== i) : [...s.days, i].sort() })}>{d}</button>
              );
            })}
          </div>
          {!s.days.length && <span className="error-text">Choose at least one day.</span>}
          <span className="hint row" style={{ gap: 6 }}>
            Times in {s.tz ?? "UTC"}.
            {(s.tz ?? "UTC") !== here && <button type="button" className="btn ghost sm" onClick={() => onChange({ ...s, tz: here })}>Use {here}</button>}
          </span>
        </>
      )}
    </div>
  );
}
