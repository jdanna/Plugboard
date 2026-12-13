/** A board page holds the open view's configuration locally after a change (`localConfig`), so the view does not wait
 *  for its save. When the server's copy changes, the page shows the server's copy again unless a change of this tab is
 *  still waiting or on its way. Else a change that another person saved would stay hidden, and this tab's next change
 *  would overwrite it. Local changes that a role never saves (viewers, a locked view) stay. */
export function takeServerView(s: { local: boolean; saves: boolean; waiting: boolean; sending: boolean }): boolean {
  return s.local && s.saves && !s.waiting && !s.sending;
}
