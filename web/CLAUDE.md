# Frontend

React 19 SPA. Commands and the dev stack are in the root CLAUDE.md and DEVELOPMENT.md; this file covers how the frontend
is put together. It came from the original repo: "the backend" is `app/src/` here (the app Worker), and the headers and
cache rules the original's Caddyfile set are `staticFile` in `app/src/index.ts`.

```
src/lib/api.ts         fetch wrapper; ApiError; 401 → /signin
src/lib/hooks.ts       React Query hooks, cache patching (patchRowCaches, useUpdateRow with optimistic updates; insertRow/removeRow
                       splice rows into whole-board lists, refetchOrderedLists the rest), useApiAction, invalidateBoardData,
                       useDebounced, useDebouncedSave
src/lib/autosave.ts    the save loop of a text that saves as it is typed (`useAutosave`: a save 700 ms after the typing
                       pauses, one at a time, retries, a save at the unmount, a question at the tab's close), used by
                       notebooks/sync.ts and, through `useValueAutosave` (a cell's text: a change by someone else loads,
                       or asks during unsaved edits; a cell's write resolves to `NOT_SAVED` when it failed), by the large
                       long text and HTML editors. components/SaveStatus.tsx shows its state
src/lib/storage.ts     readLocal/writeLocal (never throw) for per-browser preferences
src/lib/realtime.ts    WebSocket → batched cache invalidation, per-row refetch and splicing (new, moved, deleted rows), driven by
                       the server's event registry (lib/events.ts, from /meta: `eventType(name)` flags, never event names; `reset`
                       invalidates every query). The changed rows of one board in a batch come in one request (`POST
                       /boards/{id}/rows/batch`, up to 100; one row: `GET /rows/{id}`); more reload the lists, at most once in
                       2 to 10 s. Ordered lists fetch again at most once in 3 s (`ORDER_GAP_MS`)
src/lib/types.ts       API types: re-exports and narrows api-types.ts (generated from the backend's response models:
                       `npm run gen:api` from `shared-cases/openapi.json`, never edited by hand)
src/board/searchGroups.ts  during a search a group without a matching item hides, in every view with groups (the views
                       get the text as `search`); group reordering and "Add group" are off; a shown group opens
                       without a change of its saved collapsed state. Column filters do not hide groups.
src/pages/WorkspaceImport.tsx  Import → Another workspace (logic in workspaceImport.ts); the import page shows it only
                       when `["workspace-import-sources", wsId]` is not empty
src/board/             table view: Grid.tsx (BoardGrid, SubitemsSection) → GroupSection (rows, virtualization, fixed height,
                       AddRow) → GroupHeader, HeaderRow (column menus, resize, reorder), GridRow → CellEditor (bulk edits of
                       selected rows; CellEditProvider holds the writes once per grid, panel or Kanban); gridShared.ts (selection
                       and drag stores, GridActions, constants; dragging a selected row moves every selected row of its table,
                       `DragState.dragIds`, placed in order by `placeManyBetween`; a table view's `subitem_sort`, from subitem
                       tables' column menus, reaches every subitem table through `SubitemSortContext` and sorts in the browser,
                       `fields/sort.ts`); valueGroups.ts (a table view's
                       "Group by" a column, view only: dragging between its groups changes the value; References listing a single select's or
                       a status lookup's values, and integration status lookups, group read-only: `fields/groups.ts` `canGroupBy`); BulkBar (MoveDialog: Move to
                       board, showing the server's column plan from `/rows/move` `preview`); BoardGroupFields (board, then group: where
                       items go, for Move and Import); MergeDialog (a board's ⋯ "Merge to board": copy its filtered items and
                       subitems into another board, the server's plan from `/boards/{id}/merge` `preview`, whose `choices` are all
                       "Map columns" offers; opened from any board
                       menu through the light mergeRequest.ts store, mounted lazily by AppShell); ExportDialog (a board's ⋯
                       "Export board" → CSV, Excel, PDF or HTML, each with the same two choices: visible or all columns,
                       visible or all items; "visible" is the board page's open view with its unsaved config and search,
                       else the default view; opened the same way through exportRequest.ts. CSV and .xlsx come from
                       `/boards/{id}/export`; the PDF goes to pdf/request.ts; htmlExport.ts makes the HTML file from the
                       route's `table` texts: boardHtml.ts, pure and tested, writes one file without a picture or an
                       outside address, in the reader's scheme, `theme/engine.ts` `currentVars`; the file's one script
                       gives it a search box, groups that close, sorting by a column's name and columns that resize, and
                       reads only its own page. The summary row of each group comes from summaryData.ts, the pure
                       calculations that summary.tsx draws on the board: change a calculation there only). Also RowPanel,
                       Toolbar (filters/sort), FieldDialog, summary row
src/fields/            registry (FIELD_UI: editors, alignment, panel/card behavior), views (read-only renderers), measure (fit
                       width), icons, types (type facts from /meta: isMultiValued, hasValue, isClickable, filterInput,
                       isGroupable…; isEmptyValue, numberFormatFor), groups (Group by per type), samples (example values), text,
                       dates (date values and ranges: split, format, calendar spans), categories (chart categories per type),
                       tokens (`subColumns`: what `{Column[Inner]}` automation tokens can read, for TokenInput's menu)
src/views/             view-type registry, Kanban (`config.kanban`; kanbanFields.ts `kanbanSettings`: its columns are a single select's options or,
                       with `field_id` GROUPS_COLUMN or no such column, the board's groups: a drag then moves the card to the other group;
                       an integration status field (`record_field`, `value_type` status) that the view names gives read-only columns: no drag;
                       the backend's `viewFields` reads the same rule), CalendarView (`config.calendar`: date columns, period, and what widgets/calendarShow.tsx resolves, loads
                       and edits for the view and each calendar widget source alike: `subitem_fields`, the subitems board's date columns that put the
                       shown items' subitems on it too (one row query on the subitems board, none on public links; subitems alone, with no item date
                       column, work); `details`, `subitem_details`, `subitem_item_details` (unset: `details`, inherited): columns entries show under
                       their name, which with a subitem's item name on top makes every entry two lines tall; draws widgets/Calendar.tsx,
                       the calendar widget's calendar), GanttView (`config.gantt`: the columns it reads, group by, scale, shift; draws
                       widgets/Gantt.tsx, the Gantt widget's chart; ganttFields.tsx: resolving and guessing its columns), TableCustomize (`config.table`: group by, flatten, row shading),
                       FilesView (`config.files`: layout, types, order…; filesFields.ts: its columns, light for the registry; fileItems.ts: gathering,
                       narrowing and laying out files, pure). It reads files from the rows already loaded (Files columns, References listing them,
                       long text, whose ids `POST /boards/{id}/text-files` names) and its subitems' in one query; neither long text's nor subitems' on
                       public links. Record columns of a service's files (Dropbox, Google Drive: `fields/types.ts` `remoteFiles`) show
                       theirs too (`fileSource` "record", never on public links): `FileRef.remote` names the row and column, which
                       lib/files.ts `refPath` reads them through; drops and the toolbar's "Upload to …" send files to the service
                       (fields/upload.ts), and the viewer's Unlink only clears the cell. A Files column may keep its files in such a
                       service (`config.storage`, board/FieldDialog.tsx `FileStorageConfig`); they read by id like any stored file, and
                       `FileRef.stored_in` (`fields/types.ts` `storedIn`) only names the service. File types are in its Customize; the layout is in the view, since widgets and public pages have no
                       toolbar. On phones
                       (lib/media.ts `PHONE`) the table view is board/MobileTable.tsx: a tree of item nodes (SubitemTree's
                       ItemNode), subitems opening inside, so nothing scrolls sideways
components/File*.tsx   FileThumb (the server's preview; 202 means it's still being drawn, 204 that this browser draws the tile: lib/pdfPreview.ts, lib/picturePreview.ts; 404 that there's none), FileViewer (whole window;
                       lazy) and PdfView (lazy). Any link to a file opens the viewer through lib/files.ts `openFile` (mounted by AppShell and
                       PublicPage); a files view mounts its own, with the open file in the address (`?file=`, `?fileview=` the view). Addresses come
                       from lib/files.ts (`fileHref`, `useFileUrl`, with the row as a hint): they go through a public link, whose unlock grant
                       elements can't send, so under one they're fetched and shown as object URLs
src/notebooks/         markdown.ts (schema + Markdown tokens), Editor.tsx (TipTap, @ picker, uploads), tabKeys.ts (Tab indents instead of moving the
                       focus, as in Markdown textareas: lib/indent.ts; Escape then Tab moves it; paragraphs indent by em spaces, as Markdown reads
                       leading tabs and spaces as code), sync.ts (useNotebookSync: versioned saves on
                       lib/autosave.ts, conflicts, live updates; used by the page and widgets), modes.ts (Editor or Markdown, remembered per browser for
                       both notebooks and long text; components/ui/ViewSwitch.tsx draws the switch, also HTML/Text), Editor.tsx
                       `ReadOnlyText` (the editor without a toolbar: the item panel's box, PDFs), LongText.tsx (long text cells: the item panel's rendered
                       box and the near full-screen editor, full screen on phones, both the notebook editor with `breaks`;
                       the editor saves as the person types, as a notebook does (lib/autosave.ts `useValueAutosave`); the editor's ⋯
                       menu exports the text as shown, saved or not, as a PDF and copies its Markdown; reference titles
                       from `POST /workspaces/{id}/refs`; loaded by fields/editors.tsx through `lazyNamed`; tables and cards show
                       fields/markdownText.ts `markdownPreview`, plain text (people by name, other references as labels), without the chunk; a table cell's text opens a quick
                       popover of the Markdown itself (board/RefTextarea.tsx: references as `@Name` labels, lib/refLabels.ts, so
                       nothing else in the text changes; never the rich editor there, which escapes and drops plain text's
                       characters on save), its expand button the large editor. A long text column may say its content is
                       HTML (`config.html`, the column dialog): fields/htmlText.ts gives the plain text for cells (`htmlPreview`) and
                       fields/HtmlText.tsx (lazy) shows the HTML in a sandboxed frame without scripts, its page light or dark as the scheme is, in the item panel's box and in the
                       large view, which switches between the page ("HTML") and its text ("Text", where it is edited). Never put that
                       HTML into the app's own page)
src/layout/            MaintenanceScreen (over everything during a full restore: lib/maintenance.ts, fed by api.ts's 503s and the
                       restore's status token in sessionStorage), AppShell (sidebar; on a fresh load of `/` it opens the workspace's start page, startPage.tsx: "Make home"
                       in every page menu; dragging reorders the person's own sidebar, `PUT /sidebar/…`, viewers too, and only
                       editors move pages into or out of folders, a PATCH of `folder_id` that applies to everyone; a pointer drag, not
                       the browser's: it starts only after the pointer moves up or down by the row's height, and never on the collapsed
                       rail or by touch), pageTypes.tsx (the kinds of page: board, notebook, pane → lists, menus, glyphs, "New page"
                       entries and dialogs), pageActions.ts (notebook/pane menus), NewBoardDialog, NewPageDialog, SearchPalette
src/widgets/           layouts of widgets: WidgetGrid (12-column grid, drag to reorder; `editable`), frame.tsx (card, menu, resize),
                       registry.tsx (types: pages, board_view, notebook, summary, chart, calendar, gantt, correlate, combine), AddWidget, WidgetPage
                       (useWidgetLayout + grid, Add widget, item panel). Home (the user's dashboard) and PanePage (a shared pane) are
                       both WidgetPages. Widgets reading several boards (`sources`) load them with sources.tsx's `useSources` and
                       share its settings pieces (SourceList, ColumnList, `useWidgetSettings`) and `useSourceControls` (Filter…/Sort… in the
                       widget's menu: Toolbar's FilterEditor/SortEditor, saved per source and applied by the row query); their logic is pure and tested
                       (chartData.ts, calendarLayout.ts, correlate.ts, combine.ts; widgets.test.ts; ganttLayout.ts: gantt.test.ts). Combine stands one board in for several
                       (`combinedBoard`: a field per matched column, a group per board, or per group name with `group_by: "$groups"`) and
                       renders BoardGrid with it, read-only but for cells, whose edits go to each item's own column through BoardCtx `writeAs`;
                       new items are typed into each group's add row, on the boards BoardCtx `addTargets` names (combine.ts `addTargets`:
                       a picker beside the name when a group mixes boards); the row shows only after its group header's + (the one list
                       of "One list": always) and hides when the focus leaves it or on Escape;
                       items' subitem tables are their own boards' (BoardCtx `own`) and work as on a board. Its column widths are the
                       widget's (`view.widths`, saved by editors through BoardCtx `setWidth`), never the source boards'.
                       Widgets' New item fills in a draft first (draft.tsx: the field editors over a draft, NewItemDialog), created only on
                       confirm, from the preset picked beside its title (Modal `aside`) when the board has some. A pane's header search fills every widget's own
                       search (`PageSearchContext`, read by `useWidgetSearch`). Panes and home share their layout settings and header pieces
                       through WidgetPage.tsx `useLayoutPage` (⋯ menu entries, tab strip, Locked/Add widget, the body). Optional tabs
                       (`tabs`, `?tab=`) are layouts of their own: it hands the grid the open tab's widgets (`onTab`) and puts saves back
                       among the rest, so the grid knows nothing of tabs; they show beside the page's name in components/ui/TabStrip.tsx, as a board's views
                       do. "Window height" (`fill_height`, WidgetGrid `fill`) sizes rows so the layout ends at the window's bottom. A correlate widget's other board may show each line's matches as a
                       summary instead (`summarize`: its `fields` by `ops`, picked with the summary widget's `SummaryColumns`). Correlate's
                       (CorrelateNew.tsx: every board, three across) makes linked items through `createLinked`; opened from a
                       line's right-click (WidgetFrame `menu` as a function of the element clicked), it checks the board clicked over and
                       links what it makes to the line's items. A connection picked on one board's form fills in each other
                       board's one column to the same board (correlate.ts `sharedPicks`), checked or not, and checks nothing.
                       Each form always shows its board's link columns (`linkColumns`), in the board's column order; one that
                       `createLinked` sets shows "The new <board> item" (DraftForm `notes`) and isn't written from the form
src/backups/           restoring one board from a backup: restoreRequest.ts (the light store that opens the dialog, from a board's ⋯
                       "Restore from a backup…" and from backups pages), RestoreBoardDialog (lazy, mounted by AppShell: pick a backup, "As a
                       copy" or "In place", then the run's progress and result), SnapshotBoards (the card on backups pages),
                       FileRetentionWarning, snapshots.ts (types and queries: `["snapshots", wsId]`, `["snapshot-boards", wsId, id]`,
                       `["restores", wsId]`, polled while a restore runs)
src/settings/          one settings area under /settings/*: sections.tsx (registry → nav, routes, search palette entries,
                       who sees each), SettingsLayout (nav + SectionGate), Section.tsx (SettingsSection/SettingsCard),
                       account/ (incl. appearance/), workspace/ (IntegrationsSection: connections, built from `meta.integrations`),
                       server/ (Backups.tsx, BackupSnapshots.tsx: the self-hosted edition's Backups page, mounted by edition.selfhost.tsx: destinations,
                       schedule, snapshots with a board restore, downloads; backupShared.tsx is also used by the hosted page;
                       Database.tsx: the database size, `["instance", "database"]`, polled while a scan runs; its pure
                       helpers in databaseSize.ts; its Trash card and the Trash dialog empty a workspace's trash through
                       layout/emptyTrash.ts; DeleteWorkspace.tsx: the workspace delete, after the typed name);
                       Members.tsx exports MemberRow (also used by Server → Workspaces)
src/theme/             color.ts (hex/mix/contrast/OKLCH), schemes.ts (presets, Appearance types), engine.ts (schemeVars, applyAppearance, currentVars)
src/pages/             route pages; PasswordReset (`/forgot-password`, `/reset-password#<token>`: the token is read from the
                       hash, taken out of the address bar and sent in bodies; signs in after); ImportPage (importMapping.ts: default column mapping; MondayImport.tsx: the monday.com tab;
                       IntegrationImport.tsx: a tab per usable connection whose provider has `imports`, `?from=integration:<id>`;
                       importRun.tsx: what the streamed imports share), ExportPage (exportOptions.ts: a board
                       export's selection; each page kind lists its formats in pageTypes `exports`)
src/pdf/               PDF exports, made in the browser: request.ts (`exportPdf`, from the Export page, the board export dialog, pages' ⋯ menus
                       and the long text editor's ⋯ menu, a `long_text` job that carries its Markdown; the shell imports only this),
                       EditorBody.tsx (notebooks' and long text's documents, the lazy TipTap part), PdfMaker (PdfHost, mounted by AppShell: draws the page off-screen in
                       PRINT_SCHEME, captures each page with html-to-image, downloads), paginate.ts, writer.ts (image-per-page PDF)
src/automations/       AutomationsPanel (list, runs); AutomationEditor: the flow top to bottom on FlowCanvas (nodes, + on edges to
                       insert, branches forking into a column per path, zoom, following what's added), the selected node's settings in its inspector
                       (StepSettings: inputs per `/meta` setting type; conditions and paths reuse Toolbar's FilterEditor). flow.ts:
                       the step tree and its addresses (pure, tested), which match the backend's run log step ids. TokenInput is the `{ }` picker;
                       its *Token reference* link opens pages/TokenReference.tsx (`/help/tokens`, a new tab: specials and functions from
                       /meta, the syntax written there, so a new kind of token goes on it too). A trigger with
                       `for_each_row` (the schedule: ScheduleInput, schedule.ts `scheduleText`; "Manually", whose `manual` gives the card a "Run now"
                       button, `POST /automations/{id}/run`) shows its conditions as the items it runs on
src/layout/, src/components/ui/
src/styles/            plain CSS with tokens in tokens.css (no CSS framework)
```

## Tests

`npm test` runs Vitest over `src/**/*.test.ts` (config in `vitest.config.ts`, Node environment; a file needing a DOM starts
with `// @vitest-environment happy-dom`, as `notebooks/markdown.test.ts` does for the editor's Markdown round trip). They
cover pure logic: filter clauses (`board/filters.test.ts`, against the backend's cases in
`shared-cases/filter_clauses.json`), positions, colors and presets, notebook Markdown. Test files are excluded
from `tsconfig.json` (they may read fixtures outside `src/`), so `typecheck` doesn't check them. Add a test when you change
logic that has to agree with the backend or that a screenshot can't show.

## Conventions

- Query keys: `["me"]` (user, workspaces, superadmin, `appearance`), `["meta"]`, `["boards", wsId]`, `["board", boardId]`, `["rows", boardId, query]` (`query` normalized by `rowsQuery`: no empty `q`/`sort`, so the same rows share one entry),
  `["notebooks", wsId]`, `["notebook", notebookId]`, `["notebook-refs", notebookId]` (seeded by the notebook's fetch), `["panes", wsId]`, `["pane", paneId]`,
  `["row", rowId]`, `["subitems", rowId]`, `["activity", rowId]`, `["comments", rowId]`, `["folders", wsId]`,
  `["dashboard", wsId]`, `["members", wsId]`, `["connections", wsId]` (integrations), `["record-options", fieldId, q]` (a record
  column's picker), `["remote-choices", connectionId, kind]` (a step's list from a service, automations/RemoteChoice.tsx: Slack's channels; a list that depends on other settings of the step, named by the setting's `context`, adds them: `["remote-choices", connectionId, kind, {repo}]`; an import's provider filter, integrations/ImportChoiceFilter.tsx, shares the key without a context and adds the query string with one: `["remote-choices", connectionId, kind, "<query>"]`), `["identities"]` (the person's linked service accounts, settings/account/LinkedAccounts.tsx; IntegrationCallback invalidates it after "Link GitHub"), `["automations", boardId]` (refetched on any schema event: their text comes with columns' current names),
  `["trash", wsId, q]` (infinite; refetched on events with
  the registry's `trash` flag), `["inbox"]` (the bell, layout/InboxBell.tsx; infinite; refetched on the `inbox` flag), `["notifications"]`
  (notification settings), `["formulas", wsId, request]` (the answers of a summary widget's formula tiles; a public
  page: `["formulas", "public", paneId, widgetId]`). Realtime invalidation in
  `realtime.ts` depends on these shapes; change both together.
- Formula tiles of the summary widget (`widgets/FormulaTiles.tsx`, pure parts in `widgets/formulaTiles.ts`): the server
  computes the answers (`POST /workspaces/{id}/formulas/evaluate`; a public page: `GET
  /panes/{id}/widgets/{id}/formulas` through its link, found with `PublicPaneContext`). The browser never evaluates a
  formula. A stored formula names columns by id; `displayExpression` shows names, and the server stores ids at the save.
  With one board, the tiles stand among that board's tiles; with several, in a block "Formulas". A source without a
  column loads no rows (`readsRows`, `useSources`' `wantsRows`, `prefetchSources`). Live updates mark a workspace's
  answers out of date at most once in 5 seconds (`lib/formulaRefresh.ts`). The text box, the column chips and the
  function list are `board/FormulaInput.tsx`, which the Formula column's settings also use. The function list is a table
  with a search box and one line for each function (`splitDoc`: the call, then the text after " – " of the doc).
- Widget layouts: a type needs a component (rendering `WidgetFrame`) in `widgets/registry.tsx` and a `WidgetType` in
  `app/src/services/layouts.ts` that checks what it points at on save and hides it from readers who can't see it. A type set
  up in the Add dialog gives its def a `Setup` form and `blank`, and its completeness goes in `isReady` (`widgets/types.ts`).
  Widgets that need heavy code (the notebook editor, charts) are `lazyNamed` in the registry. Menu items that change the layout (`onChange`) show
  only when `useFrame().editable` (a pane's viewers can't change it).
- Page kinds: everything that lists or creates pages (sidebar, Pages widget, search, Home's *Add page*) goes through
  `layout/pageTypes.tsx` (`PAGE_TYPES`, `usePages`, `usePageMenu`, `useNewPage`), so a new kind is one entry there plus the
  places its header lists; don't add per-kind branches elsewhere.
- The item panel's open row lives in the URL (`?row=&rowtab=`, and `comment=` to scroll to one comment); `useRowParam()` (`board/context.tsx`) reads and sets it. The
  board, home, pane and notebook pages each render `RowPanel` over themselves; outside a board context it takes `openRow`.
- Board-scoped components read `useBoardCtx()` (`board`, `rootBoard`, `members`, `canEdit`, `openRow`).
  Subitem grids and the row panel re-provide it with the subitems board. `findField(ctx, id)` searches this
  board, the root, the subitems board and linked boards.
- Row queries (`rowsQuery`) and exports (`selectionBody`) send `tz` (`lib/util.ts` `timeZone()`): day filters on times read
  days where the viewer is, as the table shows them.
- Filter semantics (`activeFilters`, `clauses` in `Toolbar.tsx`) mirror `app/src/services/filters.ts`. Every filter UI is
  FilterEditor; on a column that `holdsDates` its comparisons read in words (`filterOperators`: "is after" for `gt`, so "> 7 days ago"
  isn't read as "more than 7 days ago") and its value is a day or one counted from today (`DayInput`: `today`, `today-7`;
  `fields/dates.ts` `relativeDay`, read on the server where the viewer is).
  Change both together (and the shared cases). Both ignore half-built filters (no value yet), so API queries behave like the UI.
- Keys of the pickers (`fields/editors.tsx`): in the item panel and the New item dialog (`mode="panel"`), ↑, ↓ or a
  typed character open a field's list (`popoverTriggerKeys`; the character goes into the search box through
  `searchSeed`). In a table the arrow keys move between cells, so only Enter and Space open. In every `SearchList`, ↑
  and ↓ highlight a choice (`data-highlight`, found in the DOM: a choice must be a `button.option-btn` or
  `button.option-main`) and Enter picks it. They start from the current value: a single select's list opens with it
  highlighted (`showChosen`; Enter on it keeps it), other lists go to the first chosen choice on the first arrow key.
  A text field's edit commits on blur, never on Tab's keydown.
  Tab and Shift+Tab out of a single select's list commit too (`SearchList` `onTab`): the choice that ↑ or ↓ went to
  is picked, else the one option that the typed text leaves. Tab never creates an option, and it changes nothing when
  no key chose a choice. `board/cellTab.ts` sends `TAB_COMMIT` into the popover after the focus moved on, because its
  capture handler stops the keydown before the list sees it. Lists of several values (multi-select, people,
  connections) do not commit on Tab: Enter toggles there.
- Tab and Shift+Tab between cells (`board/cellTab.ts`): in a table row, the item panel, a subitem tree and the New item
  dialog, the cell that Tab reaches opens its editor at once (text selected, a picker's list, a date's popover, long
  text's quick editor), so typing and the arrow keys work without Enter. An editor marks its trigger `data-cell-edit`
  ("open": Tab clicks it; "focus": Tab only focuses it); a cell without the mark is skipped. The handlers run in the
  capture phase (`onKeyDownCapture`), before a popover's focus loop. In a table, Tab past a row's end goes to the next
  row, past the group's last row to "+ Add item"; Tab in "+ Add item" with a name makes the item and opens its next
  cell (`editNewRow`, by the row's `data-row-id`). The New item dialog opens with the name's text box open. ↑ and ↓
  in a top-level table go on into the groups above and below (`tableRows`).
- ← and → close and open the sidebar folder under the pointer (`BoardNav` in `layout/AppShell.tsx`), with the rules of
  `lib/hoverKeys.ts`, as a board's groups do.
- Enter in a text box that submits, saves or creates goes through `isEnter(e)` (`lib/util.ts`): it is false while an input
  method (Japanese, Chinese, Korean) confirms a word. Never test `e.key === "Enter"` on a text input.
- A dialog that shows a secret once (an API key, a webhook secret, backup codes) uses `Modal keepOpen`: only its own button
  closes it. A prompt for a password uses `prompt({ secret: true, minLength })` (`MIN_PASSWORD`). A danger confirmation
  focuses Cancel. Error toasts stay 10 seconds and have a close button (`ERROR_TOAST_MS`).
- A button that creates or saves is disabled while its request runs, so a second click sends nothing.
- A Durable Object stores at most 2 MB in one row, and the local runtime does not enforce it. `lib/valueSize.ts` warns
  before a save and sends nothing: an item's values take at most 1 MB (the row also holds a search copy of their text),
  a notebook at most 500,000 characters. `useUpdateRow`, `useCreateRow` and the bulk edit check it through
  `checkItemSize`, the notebook save through `notebookTooLarge`, and the long text and HTML editors stay open with a
  warning (`TooLargeBanner`). A new path that writes item values or a notebook body checks it too. The server refuses
  the same sizes (`MAX_ITEM_BYTES`, 413 `item_too_large`; `MAX_BODY`, 422): change both together.
- Every drag has a keyboard way: the item menu's Move up and Move down (`board/rowMoves.ts`), the column menu's Move left
  and Move right, a Kanban column's menu (`stepColumn`), the sidebar menus' Move up and Move down (`stepPosition`), the
  widget menu's Move and Height (`stepLayout`, `layoutEntries`; no left or right in one column). In a Gantt chart: the
  arrow keys move a bar (Alt the start, Shift the end; `keyKind`), "Schedule from today" dates an unscheduled item,
  and the bar's context menu adds and removes dependencies (`widgets/ganttDeps.ts`). A new drag needs such a way too.
- Hint text and placeholders use `--hint`, not `--muted`: `theme/engine.ts` derives it so that it reads at 4.5:1 on every
  surface of a scheme (`readable` in `theme/color.ts`). `ui.css` stops animations under `prefers-reduced-motion`.
- Every request of a signed-in page (also uploads, downloads and streamed answers) sends `signedInHeaders()`
  (`lib/api.ts`): the tab's id and the shown workspace.
- The API reference links point to `/api/openapi.json` (`API_REFERENCE`): the web build copies
  `shared-cases/openapi.json` there (`vite.config.ts` `openapi()`), and the app Worker serves it as a static file.
- `canEditRole(role)` gates editing UI; the server is the authority. Never rely on hidden UI for security.
- API calls from event handlers go through `run = useApiAction()`: `run(fn, { failed, ok?, invalidate? })` toasts and
  refreshes; don't hand-write try/toast blocks. Board context for a top-level board comes from `useBoardCtxValue`.
- `prefetchShell` (`lib/hooks.ts`, called at boot by `main.tsx`) starts `/me`, `/meta`, the opened page's own queries (a
  board's detail and whole-row list, a pane, a notebook) and the stored workspace's sidebar lists before any component
  renders, so they go out together instead of a round trip apart. It reuses the pages' query definitions (`boardQuery`,
  `rowsQuery`, `paneQuery`, `boardsQuery`…): a new page or list query should be defined that way and added there.
- A layout page starts its widgets' boards and sources' rows as soon as it has the layout (`widgets/sources.tsx`
  `prefetchSources`, called by `useLayoutPage`), with `sourceRowsQuery`, the query `useSources` runs: change both together.
  A summary or a chart asks for a tally of only the columns it reads (`sourceColumns`, `tallyQuery`, `POST
  /boards/{id}/rows/tally`), unless the cache holds the board's whole list already. Its rows are then stand-ins
  (`tallyPage`): one row object for each distinct set of values, repeated once for each item, with only those values and
  the group, and no order. Live updates fetch a tally again (`refetchBoardLists`, `refetchOrderedLists`). A public page
  has no tally route and asks for the rows with only those values (the row query's `fields`). A new widget kind that
  reads only some columns, and only `values` and `group_id` of a row, names them in `sourceColumns`; one that shows
  items or reads other parts of a row must not.
- An item this tab makes (`useCreateRow`, not subitems) that the board page's filters or search leave out gets a notice
  saying why (board/HiddenItemNotice.tsx, fed by `onItemCreated`; the server judges it, `POST /rows/{id}/hidden-by`, and a 404
  there means a view-limited grant hides it). OK only closes it. Filters read in words through board/filterText.ts
  `useFilterText`, which the automation editor uses too.
- `patchRowCaches` sets only the cached lists holding a row: setting any other, even to the same page, marks it updated,
  and widgets' sources recompute on update times. Filter values typed into a text box reach row queries once typing pauses
  (`useSettled` with `onlyTyped`, BoardPage and `useSources`); the board's search box keeps its text to itself (Toolbar
  `BoardSearch`) and reports it after 250 ms.
- Widget layouts load their lazy widget modules together (`widgets/registry.tsx` `useWidgetModules`, `widgetComponent`)
  and render them directly rather than suspending per widget: React reveals suspended content as each chunk lands, each
  reveal held up to 300 ms behind the last fallback, which strung a pane's widgets out over a second.
- Pages are route `lazy` chunks (`App.tsx`), settings sections are `lazyNamed` in `settings/sections.tsx`, and FieldDialog,
  RowPanel and the automations/integrations panels come from `board/lazy.ts` (mounted on first open via `useOpenedOnce`).
  Don't import those modules statically from shell code (AppShell, SearchPalette, `lib/`, `components/`): that pulls them
  back into the first load. `chunkSizeWarningLimit` (`vite.config.ts`) is set just above the largest chunk to catch it.
  pdf.js isn't bundled: `vite.config.ts` `pdfjs()` serves it under `/pdfjs/<version>/` and PdfView imports it by address.
  The build writes brotli and gzip copies of `assets/` and `pdfjs/` (`vite.config.ts` `precompress()`), which the original's Caddyfile
  served; here `public/.assetsignore` keeps them out of the upload, since Cloudflare compresses responses itself.
  TipTap and ProseMirror are only imported by `notebooks/Editor.tsx`, `markdown.ts` and `tabKeys.ts` (via NotebookPage and the lazy
  `notebooks/LongText.tsx`), and split into
  the lazy `tiptap` and `prosemirror` chunks; the shell imports no `notebooks/` module.
  A tab open across a deploy asks for the old build's chunks, which 404 (`staticFile` in `app/src/index.ts`; `index.html` is `no-cache`): the
  `vite:preloadError` listener (`main.tsx`) and the routes' `RouteError` (`App.tsx`) reload once for the new build
  (`lib/lazy.ts` `reloadForNewBuild`: not again within a minute, nor offline), else say so with a Reload button. Keep
  `RouteError` and what it uses in the shell, never lazy.
- Gantt charts (`widgets/Gantt.tsx`, logic in `ganttLayout.ts`) count time in whole local days (`dayNumber`), so daylight saving
  never moves a bar. An item reads one date column (a cell's date or range) or a start and an end column. A single date is a
  one-day bar, not a milestone (a range shrunk to a day is stored as one date); milestones are a checkbox column. Dependencies are a
  connection column listing what an item waits for, finish-to-start only, and may link across a widget's boards. Moving an
  item writes each row it moves through `useUpdateRow`, in the browser: `cascade` runs only for edits made on the chart, never for
  a date changed in a table, by an automation or through the API, and each row is its own PATCH. Links can loop, so `cascade` goes in
  dependency order, each item once. Touch screens scroll, so bars there only open. A pointer move during a drag must stay cheap on a
  big board: lines are `memo`, given plain values and the stable `GanttActions`, and `track` sets state only when the day changes.
- Charts color series with `--chart-1…8` (tokens.css: the scheme's label colors, `--c-*`, in a fixed order chosen for
  color-blind separation across the built-in schemes), unless a series is an option with its own color. Past eight, the
  colors repeat. Series fold into "Other" only past `MAX_SERIES` (400), categories past `MAX_CATEGORIES`.
- Dropdowns scroll alike: hovering an end with a mouse or pen scrolls. `Select` (`components/ui/primitives.tsx`) wraps its
  viewport in `HoverScroll`, never Radix's scroll buttons: they take room as they show and hide, so the list jumped at
  each end. Popovers use `PopoverBox`
  (`components/ui/HoverScroll.tsx`), not `Popover.Content`. Menus put `className="pop-frame"` on the Radix Content and
  wrap the items in `<HoverScroll className="menu">`. A list with its own `max-height` inside one is a `HoverScroll` too.
  The arrows take no pointer events, so the wheel, the scrollbar and touch reach the list unchanged. A list whose highlight
  follows the pointer scrolls it into view only after arrow keys (a `byKey` ref, as SearchPalette, Members and the @ picker
  do); scrolling it into view on hover would keep the list scrolling under a resting pointer. On phones (`PHONE`) a menu's
  submenus open in place of it, under a Back item (`components/ui/menu.tsx` `MenuBody`): beside it there's no room.
- Use `colorStyle()`/`cvar()` for the named palette (`COLORS` in `lib/util.ts`, `PALETTE` in `app/src/fields/select.ts`,
  both checked against `shared-cases/palette.json` by `lib/shared.test.ts`, as are the roles and `canEditRole`).
- A new field type (backend side: `app/src/fields/`, rules in the root CLAUDE.md) needs an editor in `fields/registry.ts` (`FIELD_UI`), a read-only
  view in `fields/views.tsx` (`VIEWS`), an icon in `fields/icons.tsx`, config UI in `board/FieldDialog.tsx`, width
  measuring in `fields/measure.ts` if it isn't plain text, and its groups in `fields/groups.ts` if it's `groupable`. Code
  outside `fields/` never compares `field.type` with a key: it asks `fields/types.ts` (flags from `/meta`) or the type's
  `FIELD_UI` entry; `fields/fieldTypeGuard.test.ts` fails otherwise (FieldDialog's config forms are the one exception).
  View types go in `views/registry.tsx` and the backend's `VIEW_TYPES`.
- Public links (`/p/:token`, pages/PublicPage.tsx) render the usual view, widget and notebook components with lib/api.ts in
  public mode (`setPublicLink`): every call is rewritten to `/public/<token>…`, the only POSTs are row queries and unlocking, and the
  server answers only within the page's scopes (`app/src/services/publicLinks.ts`). Components shown there must cope with 404s from reads
  the link doesn't serve and must not need `/me`. The Public links dialog opens through layout/publicLinks.ts (the shell
  imports it; the dialog is lazy). A board's forms (*Forms…* in its menu) open the same way (`{ board_id }` →
  components/FormsDialog.tsx); a form link renders pages/PublicForm.tsx, whose only POST is `/form`: plain inputs for the
  types whose `FIELD_UI` entry has `formInput`, the usual editors (as a viewer, options read-only) for the other `isFormInput` types.
  `/p/<token>` is the only route other sites may frame (`PUBLIC_PAGE` in `app/src/index.ts`: `frame-ancestors *`, no `X-Frame-Options`;
  the dialogs' *Copy embed code*, `embedCode`), so these pages must work in a third-party iframe: no cookies, and storage
  that may be partitioned or refused (sessionStorage reads are wrapped).
- Integrations are data, not code: providers, their credential fields, setup steps, kinds of record, fields, statuses and
  events come from `/meta` (`integrations`, read through `lib/integrations.ts`). Record columns (`linksRecords`) and their
  lookups (`record_field`, `config.value_type`) render through `RecordView`/`RecordFieldView`; the automation editor's
  integration setting types (`record_column`, `record_event`, `remote_values`, `remote_lines`, `integration`) read the same
  specs, so a new provider needs no frontend change. Settings marked `writes` skip read-only connections, and the editor offers a
  service's triggers and steps only while a usable, signed-in (`connected`) connection could serve them, a writable one for
  steps that write (`lib/integrations.ts` `stepAvailable`, `writableConnection`): one that isn't read-only and whose credentials
  may change the step's kind of record (`Connection.writable`; null: anything). `/integrations/callback` (pages/IntegrationCallback.tsx) finishes OAuth,
  a GitHub installation, "Create the GitHub App for me" (the manifest's code) and "Link GitHub"; `callbackRequest`
  (pages/integrationCallback.ts) tells them apart.
  Item keys (`WEB-120`) and branch names come from `lib/itemKeys.ts`, with the board's `item_keys` prefixes; it and
  `app/src/integrations/github/keys.ts` pass `shared-cases/github-branch-names.json`: change both together.
- Comment bodies, notebooks and long text hold mentions as `{{user:<id>}}` (`lib/mentions.ts` ↔ `app/src/services/mentions.ts`, shared cases in
  `shared-cases/mentions.json`). The comment box (`board/MentionTextarea.tsx`, a plain textarea with a caret-anchored
  picker, `lib/caret.ts`) shows `@Name` and encodes the people picked on send.
- Filters can name `ROW_META` (`fields/types.ts`: created/modified time and author) on any board; `filterFields(board)` lists
  them with the board's columns.
- Notebook tokens (`{{row:<id>}}`, `{{board:<id>}}`, `{{notebook:<id>}}`, `{{pane:<id>}}`, `{{file:<id>}}`, `{{user:<id>}}`) are parsed by
  `notebooks/markdown.ts` and `app/src/services/notebooks.ts`: change both together. Page references (chips, the @ picker,
  pasted links) go through one path driven by `PAGE_TYPES`; refs are keyed by the kind's `path`, so a new page kind needs its
  token (`PAGE_REF_KINDS`) and its resolver in `resolve_ids`, not new chip code.

## Known pitfalls

- **Theme tokens.** Color schemes set every themeable token inline on `<html>` (`theme/engine.ts` `schemeVars`), which
  beats `tokens.css`; tokens.css only holds Plugboard Dark/Light for first paint. Use tokens (`--on-fill`, `--overlay`,
  `--shadow-rgb`, `--success`…) rather than literal colors, and add any new themeable token to `schemeVars` too (Plugboard's
  presets pin exact values through `overrides`). `public/theme-init.js` replays the cached tokens (`plugboard:appearance`)
  before the app loads, so there's no flash; it's a separate file because the CSP forbids inline scripts. The server
  stores only the choice (`user_setting.appearance`, `PUT /me/appearance`); presets live in `theme/schemes.ts`. With
  nothing saved the mode is dark (not "system").
- **Notebook editor saves.** Loading a document can normalize it (tables, spacing, a trailing paragraph after a final
  table or quote) and fire TipTap updates. `NotebookPage` treats only differences from the editor's own serialization of
  what it loaded (`onLoaded`, ignoring trailing whitespace) as edits, so opening a notebook never writes it. The Markdown
  view (a textarea) saves its text as typed; switching back reloads the editor from it, re-baselining when nothing's unsaved. Live chips
  stop mouse events (`stopEvent`) so clicking one opens it without selecting the node, which typing would replace.
- **Type facts come from `/meta`**: the backend's `FieldType` flags (`multi_valued`, `has_value`, `clickable`,
  `filter_input`, `groupable`…) reach the frontend through `fields/types.ts` (`isMultiValued(type)`, `hasValue(type)`…),
  which is why AppShell waits for `/meta` before rendering. Don't hard-code type lists for them. The summary row's
  operations come with each field (`field.summary`).
- **Column icons** (`field.icon`) are Material Design Icons names. The `plugboard-mdi` plugin in `vite.config.ts` emits each
  `@mdi/svg` file as `/mdi/<name>.svg` (`staticFile` serves them with a week's cache, no SPA fallback) and builds `virtual:mdi-index`
  for the picker's search; `MdiIcon` masks the SVG in `currentColor`. Show column icons with `<TypeIcon type icon={f.icon} />`.
  Integrations show `<ProviderIcon provider={p} />`: their `logo` (a one-color SVG in `public/integrations/`, served by `staticFile` too)
  masked the same way, else their MDI `icon`.
- **Grid rows and sections are memoized** (`GridRow`, `GridCell`, `GroupSection`): an edit re-renders one row, not the
  board. Props passed down must keep their identity while unchanged: callbacks through `useStableFn`, widths as BoardGrid's
  `colWidths`, group lists from `byGroup` (which reuses unchanged lists). Selection and drag state live in stores
  (`Selection`, `Store<DragState>`), read with `useIsSelected`/`useStore` so only the rows they concern re-render; don't put
  them back in props or context values. Top-level groups render rows only near the viewport and wide tables only nearby
  columns, so code can't assume every row or cell is in the DOM. Groups a screen or more away also render their header
  and summary rows light (`lite`: same cells and heights, no tooltips, menus or calculations), and header and summary rows
  have one right-click menu per row that reads the cell under the pointer (`data-field-id`), as GridRow does: a Radix
  root per cell, times every group, mounted thousands on a board of many groups and columns.
- **Board modules import each other in a cycle** (Grid → GroupSection → Grid for subitem tables). Fine for components,
  which only use each other at render time; don't call across that cycle at module load.
- **Cells mount their popovers lazily.** `LazyPopover` (`fields/editors.tsx`, under `PopoverCell`, the status and date
  editors) renders a cell's trigger as it is and mounts the Radix popover on first hover or focus (synchronously, so the
  press or touch that follows finds it), or when opened. Hundreds of cells render at once and a popover root each was
  most of a row's cost. A new popover-style editor should go through it; its trigger must be one element without a ref,
  `onPointerEnter` or `onFocus` of its own.
- **Text and long text values show their content in a tooltip** (`fields/views.tsx` `TextTip`): a text only where its
  place cuts it off, a long text its first 5 lines (`tipLines`). A Reference's list and an integration record's chip
  have one tooltip for the whole value (`group`: the tooltips of the parts are off). The window is a plain portal that opens after a wait on
  hover, never a Radix root for each cell, and the size check runs on hover only.
- **Boards and rows don't refetch on tab focus** (`boardQuery`, `rowsQuery`); everything else does (`main.tsx`'s
  defaults). Live updates keep them current, and `realtime.ts` refetches every active query when the WebSocket comes
  back after a drop. Don't rely on focus refetching to heal board data.
- **Measuring the DOM per cell thrashes layout.** Hundreds of cells mount at once (a scroll step, a load); anything that
  reads layout after writing to it, per cell, makes the browser lay the page out again for each. `FitItems` batches its
  cells in one microtask (reads for all, then writes) and the `Checkbox` primitive shows its mark with CSS rather than
  Radix's Indicator (which reads computed styles on mount). Keep new cell content free of per-mount measuring, or batch it.
