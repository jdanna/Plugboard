import { useState } from "react";
import { Skeleton } from "../components/ui/primitives";
import { useToast } from "../components/ui/toast";
import { useMeta } from "../lib/hooks";
import { copy } from "../lib/util";
import { SettingsCard } from "../settings/Section";

/** What automation text fields accept ({Column}, {$special}, {Column[Inner]}, {Date+N}, {= formula}), opened from the token
 *  picker in a new tab so the editor keeps its state. Special tokens and functions come from /meta, so the page stays current;
 *  every example copies on click. */
export function TokenReference() {
  const meta = useMeta();
  const toast = useToast();
  const [q, setQ] = useState("");
  const Chip = ({ text, title }: { text: string; title?: string }) => (
    <button type="button" className="token-chip mono" title={title ?? "Copy"}
      onClick={() => copy(text).then(() => toast.info(`Copied ${text}`), (e) => toast.error("Couldn't copy", e))}>{text}</button>
  );
  const functions = (meta.data?.formula_functions ?? []).filter((f) => !q.trim() || `${f.name} ${f.doc}`.toLowerCase().includes(q.trim().toLowerCase()));
  return (
    <div className="page">
      <div className="page-inner transfer-page">
        <div className="page-header"><h1>Token reference</h1></div>
        <p className="muted transfer-lead">
          Automation text fields (comments, emails, values to set, webhook bodies, QuickBooks fields…) fill in tokens in braces
          when the automation runs. The <span className="mono">{"{ }"}</span> button beside each field inserts them. Click an example to copy it.
        </p>
        <div className="stack" style={{ gap: 16 }}>
          <SettingsCard title="Columns" description="A column of the item, by name (any case): its value as the board shows it. Renaming a column renames its tokens too.">
            <div className="token-grid"><Chip text="{Name}" /><Chip text="{Status}" /><Chip text="{Due date}" /></div>
          </SettingsCard>
          <SettingsCard title="Columns of linked items and records"
            description="A Connection, a Reference to one, or an integration column (QuickBooks, Paddle) opens the columns of what it links: Column[Inner]. Several linked items give a comma-separated list.">
            <div className="token-grid"><Chip text="{Client[Email]}" /><Chip text="{Invoice[Balance due]}" /><Chip text="{Project[Owner]}" /></div>
          </SettingsCard>
          <SettingsCard title="The subitem that starts it"
            description="With “When a subitem is added” or “When a subitem column changes”, steps act on the item, and $subitem is the subitem: {$subitem[Column]} reads its columns (days add as on any date: {$subitem[Due]+2}), and the $subitem specials below name it. “Change a subitem column” sets one of its columns.">
            <div className="token-grid"><Chip text="{$subitem[Owner]}" /><Chip text="{$subitem[Due]+2}" /><Chip text="{$subitem.title}" /></div>
          </SettingsCard>
          <SettingsCard title="The record that starts it"
            description="When a record of a connected service starts the automation (a linked record changes, an item is added for a new record, a record names the item), {$record.id}, {$record.name} and {$record.url} give that record. A record column takes the id: “Create a subitem” and “Change a column” can link the record with it. In other automations they're empty.">
            <div className="token-grid"><Chip text="{$record.id}" /><Chip text="{$record.name}" /><Chip text="{$record.url}" /></div>
          </SettingsCard>
          <SettingsCard title="Mentions"
            description="In “Post a comment”, {@…} @mentions people, who are notified as when someone mentions them (if they can see the item): a People column's people, who triggered the automation, or a member by name. In other text it writes their names.">
            <div className="token-grid"><Chip text="{@Owner}" /><Chip text="{@$user}" /><Chip text="{@Alex Kim}" /></div>
          </SettingsCard>
          <SettingsCard title="Special tokens" description="About the item, the board, who triggered the automation and what changed.">
            {!meta.data ? <Skeleton rows={4} /> : (
              <table className="token-table">
                <tbody>
                  {meta.data.tokens.filter((t) => !t.step).map((t) => (
                    <tr key={t.token}><td><Chip text={`{${t.token}}`} /></td><td className="muted">{t.label}</td></tr>
                  ))}
                </tbody>
              </table>
            )}
          </SettingsCard>
          {meta.data?.tokens.some((t) => t.step) && (
            <SettingsCard title="What earlier steps give"
              description="Some steps hand on what they got to the steps after them, which offer these tokens. Before such a step has run, they're empty; after several, they hold the last one's.">
              <table className="token-table">
                <tbody>
                  {meta.data.tokens.filter((t) => t.step).map((t) => (
                    <tr key={t.token}><td><Chip text={`{${t.token}}`} /></td>
                      <td className="muted">{t.label} (after “{meta.data!.actions.find((a) => a.key === t.step)?.label ?? t.step}”)</td></tr>
                  ))}
                </tbody>
              </table>
            </SettingsCard>
          )}
          <SettingsCard title="Days from a date"
            description="Add +N or -N days to any date token: today, a date column, a linked record's date. A date range moves both ends. Times are in UTC.">
            <div className="token-grid"><Chip text="{$today+30}" /><Chip text="{$today-7}" /><Chip text="{Due date+14}" /><Chip text="{Invoice[Due date]-3}" /></div>
            <p className="hint" style={{ marginTop: 8 }}>
              Weeks, months or years: <Chip text={'{= DATEADD({Due date}, 1, "months")}'} />. A column whose name ends in +N (say “Phase+1”) is read as that column.
            </p>
          </SettingsCard>
          <SettingsCard title="Inline formulas"
            description="{= …} works out a formula, written as in a Formula column: columns in braces, operators and the functions below.">
            <div className="token-grid">
              <Chip text="{= {Qty} * {Price}}" /><Chip text={'{= IF({Budget} > 1000, "large", "small")}'} />
              <Chip text={'{= UPPER(LEFT({Name}, 3))}'} /><Chip text="{= DAYS({Due date}, TODAY())}" /><Chip text="{= ROUND({Hours} * 1.2, 2)}" />
              <Chip text="{= RANDOMID(6)}" /><Chip text={'{= RANDOMID(10, "letters")}'} />
            </div>
            <p className="hint" style={{ marginTop: 8 }}>
              Operators: <span className="mono">+ - * / % ^</span> (numbers; a date plus a number is days on), <span className="mono">&</span> (joins text),{" "}
              <span className="mono">= &lt;&gt; &lt; &gt; &lt;= &gt;=</span>, <span className="mono">and or not</span>.
              {" "}RANDOMID gives a new code each run, not checked against others: for IDs, use letters and 8 or more characters.
            </p>
            <input className="input" style={{ margin: "12px 0 8px", maxWidth: 320 }} placeholder="Search functions" value={q} onChange={(e) => setQ(e.target.value)} />
            {!meta.data ? <Skeleton rows={4} /> : (
              <table className="token-table">
                <tbody>
                  {functions.map((f) => {
                    const [usage, ...rest] = f.doc.split(" – ");
                    return <tr key={f.name}><td><Chip text={usage} title={`Copy ${usage}`} /></td><td className="muted">{rest.join(" – ")}</td></tr>;
                  })}
                  {!functions.length && <tr><td className="hint">No function matches “{q}”.</td></tr>}
                </tbody>
              </table>
            )}
          </SettingsCard>
          <SettingsCard title="Subitem lines"
            description="Steps that make one line per subitem (a QuickBooks invoice's lines) read the subitem's columns in those lines' fields; the item's own columns everywhere else.">
            <div className="token-grid"><Chip text="{Name}" /><Chip text="{Hours}" /></div>
          </SettingsCard>
          <SettingsCard title="Braces, JSON and errors">
            <ul className="token-notes">
              <li>Braces holding quotes or other braces stay as typed, so JSON like <span className="mono">{'{"name": "{Name}"}'}</span> fills in only <span className="mono">{"{Name}"}</span>.</li>
              <li>A backslash keeps a brace as is: <span className="mono">{"\\{Name\\}"}</span> writes <span className="mono">{"{Name}"}</span>.</li>
              <li>Something that can't be filled in writes <span className="mono">#ERROR(…)</span> with the reason: a column that doesn't exist
                (<span className="mono">#ERROR(Unknown column {"{Nmae}"})</span>), a formula that fails, a day offset on something that isn't a date.</li>
            </ul>
          </SettingsCard>
        </div>
      </div>
    </div>
  );
}
